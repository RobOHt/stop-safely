import {
  PortError,
  TransportError,
  type CallTarget,
  type PerShipmentResult,
  type ShipBobShipmentStatus,
  type Transport,
  type WarehouseOrderView,
  type WarehousePort,
} from '../core/types';
import { getHeader, parseRetryAfterMs } from './transport';

export const SHIPBOB_API_VERSION = '2026-07';

export interface ShipBobPortConfig {
  token: string;
  channelId: string;
  baseUrl?: string;
}

interface WireStatusDetail {
  id?: number;
  name?: string | null;
  description?: string | null;
}

interface WireShipment {
  id: number;
  status: ShipBobShipmentStatus;
  status_details?: WireStatusDetail[] | null;
  tracking?: {
    tracking_number?: string | null;
  } | null;
}

interface WireOrder {
  id: number;
  reference_id?: string | null;
  status: WarehouseOrderView['status'];
  shipments?: WireShipment[] | null;
}

interface WireErrorDetail {
  code?: string;
  message?: string | null;
}

interface WireBulkHoldItem {
  id: number;
  is_success: boolean;
  error?: WireErrorDetail | null;
}

interface WireBulkHoldResponse {
  summary: {
    total: number;
    successful: number;
    failed: number;
  };
  results?: WireBulkHoldItem[] | null;
}

interface WireCanceledShipment {
  shipment_id: number;
  action?: string;
  is_success: boolean;
  reason?: string | null;
}

interface WireCancelOrderResponse {
  order_id?: number;
  status: 'Success' | 'Failure' | 'PartialSuccess';
  canceled_shipment_results?: WireCanceledShipment[] | null;
}

function tryParseJson(body: string): unknown {
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function extractErrorDetails(body: string): { code?: string; message?: string } {
  const parsed = tryParseJson(body);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    const code = typeof obj.code === 'string' ? obj.code : undefined;
    const message = typeof obj.message === 'string' ? obj.message : undefined;
    return { code, message };
  }
  return {};
}

export function createShipBobPort(config: ShipBobPortConfig, transport: Transport): WarehousePort {
  const baseUrl = (config.baseUrl ?? 'https://api.shipbob.com').replace(/\/+$/, '');

  async function requestJson<T>(
    target: CallTarget,
    method: 'GET' | 'POST',
    path: string,
    body: unknown | undefined,
    isWrite: boolean,
    extraHeaders?: Record<string, string>,
  ): Promise<{ status: number; data: T | null }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.token}`,
      Accept: 'application/json',
      ...extraHeaders,
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let response;
    try {
      response = await transport({
        target,
        method,
        url: `${baseUrl}${path}`,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      if (err instanceof TransportError) {
        if (err.kind === 'timeout') {
          throw new PortError(
            'warehouse',
            target,
            isWrite ? 'unknown_effect' : 'transient',
            err.message,
          );
        }
        throw new PortError('warehouse', target, 'transient', err.message);
      }
      throw new PortError(
        'warehouse',
        target,
        isWrite ? 'unknown_effect' : 'transient',
        err instanceof Error ? err.message : String(err),
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new PortError('warehouse', target, 'auth', `ShipBob authentication failed (${response.status})`, {
        httpStatus: response.status,
      });
    }

    if (response.status === 429) {
      const retryHeader = getHeader(response.headers, 'x-retry-after') ?? getHeader(response.headers, 'retry-after');
      const details = extractErrorDetails(response.body);
      throw new PortError(
        'warehouse',
        target,
        'throttled',
        details.message ?? 'ShipBob rate limit exceeded (HTTP 429)',
        {
          httpStatus: 429,
          retryAfterMs: parseRetryAfterMs(retryHeader, 2000),
          code: 'RATE_LIMITED',
        },
      );
    }

    if (response.status === 404) {
      if (!isWrite) {
        return { status: 404, data: null };
      }
      throw new PortError('warehouse', target, 'not_found', 'ShipBob resource not found', {
        httpStatus: 404,
      });
    }

    if (response.status >= 500) {
      throw new PortError('warehouse', target, 'transient', `ShipBob server error (HTTP ${response.status})`, {
        httpStatus: response.status,
      });
    }

    if (response.status < 200 || response.status >= 300) {
      const details = extractErrorDetails(response.body);
      throw new PortError(
        'warehouse',
        target,
        'rejected',
        details.message ?? `ShipBob request rejected (HTTP ${response.status})`,
        {
          httpStatus: response.status,
          code: details.code,
        },
      );
    }

    const parsed = tryParseJson(response.body) as T | null;
    if (parsed === null) {
      throw new PortError(
        'warehouse',
        target,
        isWrite ? 'unknown_effect' : 'transient',
        'ShipBob returned invalid JSON',
        { httpStatus: response.status },
      );
    }

    return { status: response.status, data: parsed };
  }

  return {
    provider: 'shipbob',

    async findOrder(referenceId: string): Promise<WarehouseOrderView | null> {
      const query = encodeURIComponent(referenceId);
      const res = await requestJson<WireOrder[]>(
        'warehouse.findOrder',
        'GET',
        `/${SHIPBOB_API_VERSION}/order?ReferenceIds=${query}`,
        undefined,
        false,
        { shipbob_channel_id: config.channelId },
      );

      if (!res.data || !Array.isArray(res.data) || res.data.length === 0) {
        return null;
      }

      const order = res.data.find((o) => o.reference_id === referenceId) ?? res.data[0]!;
      return {
        provider: 'shipbob',
        id: order.id,
        referenceId: order.reference_id ?? referenceId,
        status: order.status,
        shipments: (order.shipments ?? []).map((s) => ({
          id: s.id,
          status: s.status,
          statusDetails: (s.status_details ?? [])
            .map((d) => d.name)
            .filter((n): n is string => typeof n === 'string' && n.length > 0),
          trackingNumber: s.tracking?.tracking_number ?? null,
        })),
      };
    },

    async holdShipments(shipmentIds: number[]): Promise<PerShipmentResult[]> {
      const res = await requestJson<WireBulkHoldResponse>(
        'warehouse.hold',
        'POST',
        `/${SHIPBOB_API_VERSION}/shipment:bulkPlaceOnHold`,
        {
          shipment_ids: shipmentIds,
          reserve_inventory: true,
        },
        true,
        { shipbob_channel_id: config.channelId },
      );

      return (res.data?.results ?? []).map((item) => ({
        shipmentId: item.id,
        ok: Boolean(item.is_success),
        code: item.is_success ? null : (item.error?.code ?? 'HOLD_FAILED'),
        message: item.is_success ? null : (item.error?.message ?? null),
      }));
    },

    async releaseShipments(shipmentIds: number[]): Promise<PerShipmentResult[]> {
      const res = await requestJson<WireBulkHoldResponse>(
        'warehouse.release',
        'POST',
        `/${SHIPBOB_API_VERSION}/shipment:bulkReleaseHold`,
        {
          shipment_ids: shipmentIds,
        },
        true,
        { shipbob_channel_id: config.channelId },
      );

      return (res.data?.results ?? []).map((item) => ({
        shipmentId: item.id,
        ok: Boolean(item.is_success),
        code: item.is_success ? null : (item.error?.code ?? 'RELEASE_FAILED'),
        message: item.is_success ? null : (item.error?.message ?? null),
      }));
    },

    async cancelOrder(orderId: number) {
      const res = await requestJson<WireCancelOrderResponse>(
        'warehouse.cancel',
        'POST',
        `/${SHIPBOB_API_VERSION}/order/${orderId}:cancel`,
        undefined,
        true,
        { shipbob_channel_id: config.channelId },
      );

      const data = res.data!;
      const shipments: PerShipmentResult[] = (data.canceled_shipment_results ?? []).map((item) => ({
        shipmentId: item.shipment_id,
        ok: Boolean(item.is_success),
        code: item.is_success ? null : (item.reason ?? 'CANCEL_FAILED'),
        message: item.reason ?? null,
      }));

      return {
        status: data.status,
        shipments,
      };
    },
  };
}
