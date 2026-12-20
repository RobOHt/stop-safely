import { formatMoney } from './messages';
import type {
  ActionResponse,
  HandoverReason,
  MerchantPolicy,
  Money,
  ShopifyOrderView,
  TraceEvent,
  WarehouseOrderView,
} from './types';

export interface NoteContext {
  runId: string;
  nowMs: number;
  orderName: string;
  response: ActionResponse;
  policy: MerchantPolicy;
  shopifyOrder: ShopifyOrderView | null;
  shopifyJobStatus: string | null;
  shopifyError: string | null;
  warehouseOrder: WarehouseOrderView | null;
  warehouseConnected: boolean;
  /** Shipment IDs that this run placed on hold and that remain on hold. */
  heldShipmentIds: number[];
  /** Shipment IDs that this run placed on hold and later released. */
  releasedShipmentIds: number[];
  expectedRefundAmount: Money | null;
  events: TraceEvent[];
}

export function formatStoreTime(ms: number): string {
  const date = new Date(ms);
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function plainHandoverReason(reason: HandoverReason | null): string {
  switch (reason) {
    case 'NOT_CONFIRMED':
      return 'the shopper has not confirmed the cancellation yet';
    case 'IDENTITY_MISMATCH':
      return 'the ticket email did not match the order';
    case 'REFUND_CAP':
      return 'the order total is above the automated refund cap';
    case 'SHOPIFY_CANCEL_FAILED':
      return 'Shopify could not cancel the order';
    case 'REFUND_FAILED':
      return 'Shopify cancelled the order, but the refund failed';
    case 'WAREHOUSE_CANCEL_FAILED':
      return 'the warehouse could not cancel the order';
    case 'WAREHOUSE_PARTIAL_CANCEL':
      return 'the warehouse only cancelled part of the order';
    case 'WAREHOUSE_EXCEPTION':
      return 'the warehouse reported an exception on the order';
    case 'DEPENDENCY_DOWN':
      return 'a required service did not respond in time';
    case 'STATE_UNKNOWN':
    case null:
      return 'the final order state could not be confirmed';
  }
}

function describeShopifyStand(ctx: NoteContext): string {
  const t = formatStoreTime(ctx.nowMs);
  const parts: string[] = [];

  if (ctx.shopifyOrder) {
    parts.push(ctx.shopifyOrder.cancelledAt ? 'cancelled' : 'open');
  } else {
    parts.push(
      ctx.response.shopify.status === 'CANCELLED'
        ? 'cancelled'
        : ctx.response.shopify.status === 'OPEN'
          ? 'open'
          : 'status unknown',
    );
  }

  if (ctx.shopifyJobStatus) {
    parts.push(`cancel job ${ctx.shopifyJobStatus}`);
  }
  if (ctx.shopifyError) {
    parts.push(`error: ${ctx.shopifyError}`);
  }

  if (ctx.shopifyOrder && ctx.shopifyOrder.refunds.length > 0) {
    const refundDescriptions = ctx.shopifyOrder.refunds.map((refund) => {
      const txParts = refund.transactions.map((tx) => {
        const err = tx.errorCode ? ` (${tx.errorCode})` : '';
        return `${formatMoney(tx.amount)} ${tx.status}${err}`;
      });
      return txParts.length > 0 ? txParts.join(', ') : `${formatMoney(refund.totalRefunded)} recorded`;
    });
    parts.push(`refunds: ${refundDescriptions.join('; ')}`);
  } else {
    parts.push('no refunds recorded');
  }

  return `Shopify (${t}): ${parts.join('; ')}.`;
}

function describeWarehouseStand(ctx: NoteContext): string {
  const t = formatStoreTime(ctx.nowMs);
  if (!ctx.warehouseConnected) {
    return `ShipBob (${t}): not connected for this order.`;
  }
  if (!ctx.warehouseOrder) {
    const heldSuffix =
      ctx.heldShipmentIds.length > 0
        ? ` Shipments placed on hold by this run: ${ctx.heldShipmentIds.join(', ')}.`
        : '';
    return `ShipBob (${t}): order details unavailable.${heldSuffix}`;
  }

  const heldSet = new Set(ctx.heldShipmentIds);
  const shipmentParts = ctx.warehouseOrder.shipments.map((s) => {
    const details = s.statusDetails.length > 0 ? ` (${s.statusDetails.join(', ')})` : '';
    const holdTag = heldSet.has(s.id) ? ', placed on hold by this run' : '';
    return `shipment ${s.id} is ${s.status}${details}${holdTag}`;
  });

  if (shipmentParts.length === 0) {
    return `ShipBob (${t}): order ${ctx.warehouseOrder.id} has no shipments.`;
  }

  return `ShipBob (${t}): order ${ctx.warehouseOrder.id}; ${shipmentParts.join('; ')}.`;
}

function buildNextSteps(ctx: NoteContext): string[] {
  const steps: string[] = [];
  const reason = ctx.response.handover_reason;
  const orderName = ctx.orderName;
  const amount = ctx.expectedRefundAmount
    ? formatMoney(ctx.expectedRefundAmount)
    : ctx.shopifyOrder
      ? formatMoney(ctx.shopifyOrder.total)
      : 'the order total';
  const sbOrder = ctx.warehouseOrder ? `order ${ctx.warehouseOrder.id}` : 'the matching warehouse order';
  const heldList = ctx.heldShipmentIds.join(', ');

  switch (reason) {
    case 'NOT_CONFIRMED':
      steps.push(`Ask the shopper to confirm that they want to cancel order ${orderName}.`);
      steps.push(`Once confirmed, run the cancel action again or process the cancellation manually.`);
      break;

    case 'IDENTITY_MISMATCH':
      steps.push(`Verify the shopper's email address and confirm the correct order number in Shopify.`);
      steps.push(`Once verified, process the cancellation manually in ShipBob and Shopify.`);
      break;

    case 'REFUND_CAP': {
      const capStr = ctx.policy.refundCap ? formatMoney(ctx.policy.refundCap) : 'the policy limit';
      steps.push(
        `In Shopify, open order ${orderName} and review the cancellation request (order total ${amount} is above the ${capStr} automated cap).`,
      );
      steps.push(`If approved, cancel ${sbOrder} in ShipBob first, then cancel and refund order ${orderName} in Shopify.`);
      steps.push(`Reply to the shopper by email once completed.`);
      break;
    }

    case 'WAREHOUSE_EXCEPTION': {
      const excIds =
        ctx.warehouseOrder?.shipments.filter((s) => s.status === 'Exception').map((s) => s.id) ?? [];
      const excText = excIds.length > 0 ? `shipment ${excIds.join(', ')}` : 'the shipment in Exception status';
      steps.push(`In ShipBob, open ${sbOrder} and inspect ${excText}.`);
      steps.push(`If the order has not packed or shipped, cancel it in ShipBob and then cancel and refund order ${orderName} in Shopify.`);
      steps.push(`Reply to the shopper by email with the result.`);
      break;
    }

    case 'DEPENDENCY_DOWN':
      steps.push(`Wait a few minutes for the unavailable service to recover.`);
      if (ctx.heldShipmentIds.length > 0) {
        steps.push(`In ShipBob, open ${sbOrder} and verify held shipment ${heldList}.`);
      }
      steps.push(`Run the cancel action again or complete the cancellation manually in ShipBob and Shopify.`);
      break;

    case 'SHOPIFY_CANCEL_FAILED':
      if (ctx.heldShipmentIds.length > 0) {
        steps.push(
          `In Shopify, open order ${orderName}, resolve the cancellation block, and cancel and refund ${amount} to the original payment method.`,
        );
        steps.push(`In ShipBob, open ${sbOrder} and cancel held shipment ${heldList} after Shopify is cancelled.`);
        steps.push(`Reply to the shopper by email once both systems are updated.`);
      } else {
        steps.push(`In Shopify, open order ${orderName} and review why the cancellation was refused.`);
        steps.push(`If the order should be cancelled, cancel it in ShipBob and Shopify and reply to the shopper by email.`);
      }
      break;

    case 'REFUND_FAILED':
      steps.push(`In Shopify, open order ${orderName} and refund ${amount} to the original payment method.`);
      if (ctx.heldShipmentIds.length > 0) {
        steps.push(`In ShipBob, open ${sbOrder} and cancel held shipment ${heldList}.`);
      }
      steps.push(`Confirm the refund with the shopper by email.`);
      break;

    case 'WAREHOUSE_CANCEL_FAILED':
      steps.push(
        `In ShipBob, open ${sbOrder} and cancel held shipment ${heldList || 'still open'}.`,
      );
      steps.push(`Confirm with the shopper by email once the warehouse cancellation is complete.`);
      break;

    case 'WAREHOUSE_PARTIAL_CANCEL':
      steps.push(
        `In ShipBob, open ${sbOrder} and cancel remaining held shipment ${heldList || 'still open'}.`,
      );
      steps.push(`Confirm with the shopper by email once the remaining package is cancelled.`);
      break;

    case 'STATE_UNKNOWN':
    case null:
      steps.push(`In Shopify, open order ${orderName} and verify whether it is cancelled and refunded.`);
      if (ctx.warehouseConnected) {
        steps.push(
          `In ShipBob, open ${sbOrder} and verify each shipment status${heldList ? ` (held by this run: ${heldList})` : ''}.`,
        );
      }
      steps.push(`Finish any remaining step manually and confirm the outcome with the shopper by email.`);
      break;
  }

  return steps;
}

function buildDoNotLines(ctx: NoteContext): string[] {
  const lines: string[] = [];
  const refundActive =
    ctx.response.refund.status === 'SUCCESS' || ctx.response.refund.status === 'PENDING';
  const shopifyCancelled = ctx.response.shopify.status === 'CANCELLED';

  for (const shipmentId of ctx.heldShipmentIds) {
    if (refundActive) {
      lines.push(
        `Do not release the hold on ShipBob shipment ${shipmentId}. The order is already refunded in Shopify.`,
      );
    } else if (shopifyCancelled) {
      lines.push(
        `Do not release the hold on ShipBob shipment ${shipmentId}. The order is already cancelled in Shopify.`,
      );
    } else {
      lines.push(
        `Do not release the hold on ShipBob shipment ${shipmentId} until you finish reviewing order ${ctx.orderName} in Shopify.`,
      );
    }
  }

  if (!ctx.response.safe_to_retry) {
    lines.push('Do not run the AI action again for this order.');
  }

  if (lines.length === 0) {
    lines.push(`Do not confirm a refund to the shopper until order ${ctx.orderName} is cancelled in Shopify.`);
  }

  return lines;
}

function buildActionLogLines(ctx: NoteContext): string[] {
  const lines: string[] = [];
  for (const ev of ctx.events) {
    const t = formatStoreTime(ev.at);
    if (ev.type === 'step_end') {
      lines.push(`${t} ${ev.step} (${ev.result}): ${ev.detail}`);
    } else if (ev.type === 'compensation') {
      lines.push(`${t} ${ev.step} (compensation): ${ev.detail}`);
    }
  }
  if (lines.length === 0) {
    lines.push(`${formatStoreTime(ctx.nowMs)} run stopped before external writes.`);
  }
  return lines;
}

function renderSuccessNote(ctx: NoteContext): { bodyText: string; bodyHtml: string } {
  const { response, orderName, runId, nowMs, warehouseConnected, warehouseOrder } = ctx;
  const amount =
    response.refund.amount && response.refund.currency
      ? `${response.refund.amount} ${response.refund.currency}`
      : null;

  let summaryLine: string;
  switch (response.outcome) {
    case 'CANCELLED_REFUNDED': {
      const whPart =
        warehouseConnected && warehouseOrder
          ? ` and cancelled ShipBob order ${warehouseOrder.id}`
          : '';
      summaryLine = `Stop Safely cancelled order ${orderName} in Shopify, sent a refund of ${amount ?? 'the order total'}${whPart}.`;
      break;
    }
    case 'CANCELLED_REFUND_PENDING': {
      const whPart =
        warehouseConnected && warehouseOrder
          ? ` and cancelled ShipBob order ${warehouseOrder.id}`
          : '';
      summaryLine = `Stop Safely cancelled order ${orderName} in Shopify, started a pending refund of ${amount ?? 'the order total'}${whPart}.`;
      break;
    }
    case 'ALREADY_CANCELLED': {
      const refundPart =
        response.refund.status === 'SUCCESS' && amount
          ? ` with a completed refund of ${amount}`
          : response.refund.status === 'PENDING' && amount
            ? ` with a pending refund of ${amount}`
            : '';
      summaryLine = `Stop Safely checked order ${orderName} in Shopify and confirmed it was already cancelled${refundPart}.`;
      break;
    }
    case 'NOT_CANCELLABLE_SHIPPED':
      summaryLine = `Stop Safely checked order ${orderName} in Shopify and stopped because the order has already shipped.`;
      break;
    case 'NOT_CANCELLABLE_AT_WAREHOUSE': {
      const releasedPart =
        ctx.releasedShipmentIds.length > 0
          ? ` Released temporary hold on shipment ${ctx.releasedShipmentIds.join(', ')}.`
          : '';
      summaryLine = `Stop Safely checked order ${orderName} and stopped because the warehouse is already packing or shipping it.${releasedPart}`;
      break;
    }
    default:
      summaryLine = `Stop Safely finished order ${orderName} with outcome ${response.outcome}.`;
      break;
  }

  const metaLine = `Order ${orderName}, run ${runId} (${formatStoreTime(nowMs)}).`;
  const bodyText = `${summaryLine}\n${metaLine}`;
  const bodyHtml = `<p>${escapeHtml(summaryLine)}</p><p>${escapeHtml(metaLine)}</p>`;
  return { bodyText, bodyHtml };
}

export function renderInternalNote(ctx: NoteContext): { bodyText: string; bodyHtml: string } {
  if (ctx.response.outcome !== 'HANDED_OVER') {
    return renderSuccessNote(ctx);
  }

  const headline1 = `Stop Safely handed this over: ${plainHandoverReason(ctx.response.handover_reason)}.`;
  const headline2 = `Order ${ctx.orderName}, run ${ctx.runId}`;

  const standLines = [
    describeShopifyStand(ctx),
    describeWarehouseStand(ctx),
    `Shopper was told: "${ctx.response.say_to_shopper}"`,
  ];

  const nextSteps = buildNextSteps(ctx);
  const doNotLines = buildDoNotLines(ctx);
  const actionLogLines = buildActionLogLines(ctx);

  const textParts = [
    headline1,
    headline2,
    '',
    'Where things stand now',
    ...standLines,
    '',
    'What to do next',
    ...nextSteps.map((step, idx) => `${idx + 1}. ${step}`),
    '',
    'Do not',
    ...doNotLines,
    '',
    'What the action did',
    ...actionLogLines,
  ];
  const bodyText = textParts.join('\n');

  const htmlParts = [
    `<p><strong>${escapeHtml(headline1)}</strong><br/>${escapeHtml(headline2)}</p>`,
    `<h3>Where things stand now</h3><ul>${standLines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>`,
    `<h3>What to do next</h3><ol>${nextSteps.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ol>`,
    `<h3>Do not</h3><ul>${doNotLines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>`,
    `<h3>What the action did</h3><ul>${actionLogLines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>`,
  ];
  const bodyHtml = htmlParts.join('');

  return { bodyText, bodyHtml };
}
