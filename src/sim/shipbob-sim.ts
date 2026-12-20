import type {
  FaultKind,
  HttpRequest,
  HttpResponse,
  OrderFixture,
  ShipBobShipmentStatus,
  SystemsSnapshot,
  WarehouseFixture,
  WarehouseOrderView,
} from '../core/types';
import { getHeader } from '../adapters/transport';
import type { VirtualClock } from './clock';
import type { SimHandleResult } from './shopify-sim';

interface InternalShipment {
  id: number;
  status: ShipBobShipmentStatus;
  previousStatus: ShipBobShipmentStatus;
  statusDetails: string[];
  skus: string[];
  trackingNumber: string | null;
}

interface InternalWarehouseOrder {
  id: number;
  referenceId: string;
  orderNumber: string;
  createdDate: string;
  shipments: InternalShipment[];
}

function jsonResponse(status: number, payload: unknown, headers: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  };
}

function deriveOrderStatus(shipments: InternalShipment[]): WarehouseOrderView['status'] {
  if (shipments.length === 0) return 'Processing';
  if (shipments.every((s) => s.status === 'Cancelled')) return 'Cancelled';
  if (shipments.some((s) => s.status === 'Exception')) return 'Exception';
  if (shipments.every((s) => s.status === 'Completed')) return 'Fulfilled';
  if (shipments.some((s) => s.status === 'Completed')) return 'PartiallyFulfilled';
  return 'Processing';
}

export interface ShipBobSimulator {
  handle(req: HttpRequest, fault: FaultKind | null): SimHandleResult;
  snapshot(): SystemsSnapshot['warehouse'];
}

export function createShipBobSimulator(
  warehouseFixture: WarehouseFixture | null,
  orderFixture: OrderFixture,
  clock: VirtualClock,
): ShipBobSimulator {
  const order: InternalWarehouseOrder | null = warehouseFixture
    ? {
        id: warehouseFixture.orderId,
        referenceId: orderFixture.legacyId,
        orderNumber: orderFixture.name,
        createdDate: orderFixture.createdAt,
        shipments: warehouseFixture.shipments.map((s) => ({
          id: s.id,
          status: s.status,
          previousStatus: s.status === 'OnHold' ? 'Processing' : s.status,
          statusDetails: [...s.statusDetails],
          skus: [...s.skus],
          trackingNumber:
            s.status === 'LabeledCreated' || s.status === 'Completed'
              ? `940011189922${s.id}`
              : null,
        })),
      }
    : null;

  function buildWireOrder(o: InternalWarehouseOrder) {
    return {
      id: o.id,
      reference_id: o.referenceId,
      order_number: o.orderNumber,
      created_date: o.createdDate,
      status: deriveOrderStatus(o.shipments),
      type: 'DTC',
      channel: { id: 56232, name: 'Northwind Shopify' },
      shipments: o.shipments.map((s) => ({
        id: s.id,
        order_id: o.id,
        reference_id: o.referenceId,
        status: s.status,
        last_update_at: new Date(clock.now()).toISOString(),
        status_details: s.statusDetails.map((name, idx) => ({
          id: idx + 1,
          name,
          description: name,
        })),
        tracking: s.trackingNumber
          ? {
              carrier: 'USPS',
              tracking_number: s.trackingNumber,
            }
          : null,
        products: s.skus.map((sku, idx) => ({
          id: idx + 1,
          sku,
          reference_id: sku,
          name: sku,
        })),
      })),
    };
  }

  function applyRacePacked(): void {
    if (!order) return;
    const target = order.shipments.find((s) => s.status === 'Processing');
    if (!target) return;
    if (!target.statusDetails.includes('Picked')) {
      target.statusDetails.push('Picked');
    }
    if (!target.statusDetails.includes('Packed')) {
      target.statusDetails.push('Packed');
    }
  }

  function handle(req: HttpRequest, fault: FaultKind | null): SimHandleResult {
    if (fault === 'error_before_effect') {
      return {
        response: jsonResponse(503, {
          statusCode: 503,
          message: 'Service temporarily unavailable.',
        }),
        effectApplied: false,
      };
    }

    if (fault === 'throttled') {
      return {
        response: jsonResponse(
          429,
          {
            statusCode: 429,
            message: 'Rate limit is exceeded. Try again in 2 seconds.',
          },
          {
            'x-retry-after': '2',
            'x-remaining-calls': '0',
          },
        ),
        effectApplied: false,
      };
    }

    if (fault === 'race_packed') {
      applyRacePacked();
    }

    const url = new URL(req.url);
    const pathname = url.pathname;

    // GET /2026-07/order?ReferenceIds=<id>
    if (req.method === 'GET' && pathname === '/2026-07/order') {
      const refIdsParam = url.searchParams.get('ReferenceIds') ?? '';
      const refIds = refIdsParam
        .split(',')
        .map((r) => r.trim())
        .filter(Boolean);
      const matches = order && (refIds.length === 0 || refIds.includes(order.referenceId)) ? [buildWireOrder(order)] : [];
      return {
        response: jsonResponse(200, matches),
        effectApplied: true,
      };
    }

    // POST /2026-07/shipment:bulkPlaceOnHold
    if (req.method === 'POST' && pathname === '/2026-07/shipment:bulkPlaceOnHold') {
      let body: { shipment_ids?: number[]; reserve_inventory?: boolean };
      try {
        body = JSON.parse(req.body ?? '{}') as { shipment_ids?: number[]; reserve_inventory?: boolean };
      } catch {
        return {
          response: jsonResponse(400, { code: 'INVALID_PARAMETER', message: 'Invalid JSON body.' }),
          effectApplied: false,
        };
      }

      const ids = body.shipment_ids;
      if (!Array.isArray(ids) || ids.length === 0) {
        return {
          response: jsonResponse(400, { code: 'VALIDATION_ERROR', message: 'shipment_ids must contain at least one id.' }),
          effectApplied: false,
        };
      }

      if (fault === 'rejected') {
        const results = ids.map((id) => ({
          id,
          is_success: false,
          error: {
            code: 'CONFLICT',
            message: 'Shipment cannot be placed on hold.',
          },
        }));
        return {
          response: jsonResponse(200, {
            summary: { total: ids.length, successful: 0, failed: ids.length },
            results,
          }),
          effectApplied: false,
        };
      }

      let successful = 0;
      let failed = 0;
      let anyEffect = false;

      const results = ids.map((id) => {
        const shipment = order?.shipments.find((s) => s.id === id);
        if (!shipment) {
          failed++;
          return {
            id,
            is_success: false,
            error: { code: 'SHIPMENT_NOT_FOUND', message: `Shipment ${id} not found.` },
          };
        }

        if (shipment.status === 'OnHold') {
          successful++;
          return { id, is_success: true, error: null };
        }

        if (shipment.status === 'Cancelled') {
          failed++;
          return {
            id,
            is_success: false,
            error: { code: 'SHIPMENT_CANCELLED', message: `Shipment ${id} is already cancelled.` },
          };
        }

        if (shipment.status === 'Completed' || shipment.status === 'LabeledCreated') {
          failed++;
          return {
            id,
            is_success: false,
            error: { code: 'SHIPMENT_SHIPPED', message: `Shipment ${id} has already been labeled or shipped.` },
          };
        }

        if (shipment.statusDetails.includes('Packed')) {
          failed++;
          return {
            id,
            is_success: false,
            error: { code: 'SHIPMENT_ALREADY_PACKED', message: `Shipment ${id} has already been packed.` },
          };
        }

        if (shipment.status === 'Exception') {
          failed++;
          return {
            id,
            is_success: false,
            error: { code: 'CONFLICT', message: `Shipment ${id} is in Exception status.` },
          };
        }

        shipment.previousStatus = shipment.status;
        shipment.status = 'OnHold';
        successful++;
        anyEffect = true;
        return { id, is_success: true, error: null };
      });

      return {
        response: jsonResponse(200, {
          summary: { total: ids.length, successful, failed },
          results,
        }),
        effectApplied: anyEffect,
      };
    }

    // POST /2026-07/shipment:bulkReleaseHold
    if (req.method === 'POST' && pathname === '/2026-07/shipment:bulkReleaseHold') {
      let body: { shipment_ids?: number[] };
      try {
        body = JSON.parse(req.body ?? '{}') as { shipment_ids?: number[] };
      } catch {
        return {
          response: jsonResponse(400, { code: 'INVALID_PARAMETER', message: 'Invalid JSON body.' }),
          effectApplied: false,
        };
      }

      const ids = body.shipment_ids;
      if (!Array.isArray(ids) || ids.length === 0) {
        return {
          response: jsonResponse(400, { code: 'VALIDATION_ERROR', message: 'shipment_ids must contain at least one id.' }),
          effectApplied: false,
        };
      }

      let successful = 0;
      let failed = 0;
      let anyEffect = false;

      const results = ids.map((id) => {
        const shipment = order?.shipments.find((s) => s.id === id);
        if (!shipment) {
          failed++;
          return {
            id,
            is_success: false,
            is_still_on_hold_due_to_other_reasons: false,
            error: { code: 'SHIPMENT_NOT_FOUND', message: `Shipment ${id} not found.` },
          };
        }

        if (shipment.status === 'OnHold') {
          shipment.status = shipment.previousStatus === 'OnHold' ? 'Processing' : shipment.previousStatus;
          anyEffect = true;
        }
        successful++;
        return {
          id,
          is_success: true,
          is_still_on_hold_due_to_other_reasons: false,
          error: null,
        };
      });

      return {
        response: jsonResponse(200, {
          summary: { total: ids.length, successful, failed },
          results,
        }),
        effectApplied: anyEffect,
      };
    }

    // POST /2026-07/order/{orderId}:cancel
    const cancelMatch = /^\/2026-07\/order\/(\d+):cancel$/.exec(pathname);
    if (req.method === 'POST' && cancelMatch) {
      const channelHeader = getHeader(req.headers, 'shipbob_channel_id');
      if (!channelHeader) {
        return {
          response: jsonResponse(400, { shipbob_channel_id: ['The shipbob_channel_id header is required.'] }),
          effectApplied: false,
        };
      }

      const requestedOrderId = Number.parseInt(cancelMatch[1]!, 10);
      if (!order || order.id !== requestedOrderId) {
        return {
          response: jsonResponse(404, { message: `Order ${requestedOrderId} not found.` }),
          effectApplied: false,
        };
      }

      if (fault === 'rejected') {
        return {
          response: jsonResponse(200, {
            order_id: order.id,
            status: 'Failure',
            canceled_shipment_results: order.shipments.map((s) => ({
              shipment_id: s.id,
              action: 'Cancel',
              is_success: false,
              reason: 'Order cannot be cancelled.',
            })),
            order: buildWireOrder(order),
          }),
          effectApplied: false,
        };
      }

      if (fault === 'partial') {
        let anyCancelled = false;
        const lastIndex = order.shipments.length - 1;
        const results = order.shipments.map((s, idx) => {
          if (idx === lastIndex) {
            return {
              shipment_id: s.id,
              action: 'Cancel',
              is_success: false,
              reason: 'UPSTREAM_ERROR',
            };
          }
          if (s.status === 'Cancelled') {
            return {
              shipment_id: s.id,
              action: 'Cancel',
              is_success: true,
              reason: null,
            };
          }
          if ((s.status === 'Processing' || s.status === 'OnHold') && !s.statusDetails.includes('Packed')) {
            s.status = 'Cancelled';
            anyCancelled = true;
            return {
              shipment_id: s.id,
              action: 'Cancel',
              is_success: true,
              reason: null,
            };
          }
          return {
            shipment_id: s.id,
            action: 'Cancel',
            is_success: false,
            reason: s.statusDetails.includes('Packed') ? 'SHIPMENT_ALREADY_PACKED' : 'CONFLICT',
          };
        });

        return {
          response: jsonResponse(200, {
            order_id: order.id,
            status: 'PartialSuccess',
            canceled_shipment_results: results,
            order: buildWireOrder(order),
          }),
          effectApplied: anyCancelled,
        };
      }

      let anyTransitioned = false;
      const results = order.shipments.map((s) => {
        if (s.status === 'Cancelled') {
          return {
            shipment_id: s.id,
            action: 'Cancel',
            is_success: true,
            reason: null,
          };
        }
        if ((s.status === 'Processing' || s.status === 'OnHold') && !s.statusDetails.includes('Packed')) {
          s.status = 'Cancelled';
          anyTransitioned = true;
          return {
            shipment_id: s.id,
            action: 'Cancel',
            is_success: true,
            reason: null,
          };
        }
        const reason = s.statusDetails.includes('Packed')
          ? 'SHIPMENT_ALREADY_PACKED'
          : s.status === 'Completed' || s.status === 'LabeledCreated'
            ? 'SHIPMENT_SHIPPED'
            : 'CONFLICT';
        return {
          shipment_id: s.id,
          action: 'Cancel',
          is_success: false,
          reason,
        };
      });

      const okCount = results.filter((r) => r.is_success).length;
      const status: 'Success' | 'Failure' | 'PartialSuccess' =
        okCount === results.length ? 'Success' : okCount === 0 ? 'Failure' : 'PartialSuccess';

      return {
        response: jsonResponse(200, {
          order_id: order.id,
          status,
          canceled_shipment_results: results,
          order: buildWireOrder(order),
        }),
        effectApplied: anyTransitioned,
      };
    }

    return {
      response: jsonResponse(404, { message: `Unknown ShipBob endpoint: ${req.method} ${pathname}` }),
      effectApplied: false,
    };
  }

  function snapshot(): SystemsSnapshot['warehouse'] {
    if (!order) return null;
    return {
      orderStatus: deriveOrderStatus(order.shipments),
      shipments: order.shipments.map((s) => ({
        id: s.id,
        status: s.status,
        onHold: s.status === 'OnHold',
        statusDetails: [...s.statusDetails],
      })),
    };
  }

  return { handle, snapshot };
}
