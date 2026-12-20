import { buildIdempotencyKey, normalizeLegacyOrderId } from '../core/engine';
import { formatOrderName } from '../core/messages';
import type {
  ActionResponse,
  CancelRequest,
  EngineDeps,
  HandoverReason,
  NoteRecord,
  ResponseVia,
  Trace,
  WarehouseState,
} from '../core/types';

const BASELINE_FAILURE_NOTE =
  'AI Agent failed to perform one or more Action steps and handed over the ticket to your team. Event log: https://northwind.gorgias.com/app/ai-agent/actions/events';

const BASELINE_FAILURE_REPLY =
  "I've passed this to our team, and they will follow up by email.";

export async function runBaselineCancel(
  request: CancelRequest,
  deps: EngineDeps,
  via: ResponseVia = 'initial',
  knownOrderName: string | null = null,
): Promise<{ response: ActionResponse; settled: Promise<Trace> }> {
  const { ports, clock, policy, ids, recorder, shopDomain } = deps;
  const startedAt = clock.now();
  const runId = ids.runId();
  const legacyOrderId = normalizeLegacyOrderId(request.order_id);
  const idempotencyKey = buildIdempotencyKey(shopDomain, request.order_id);
  const orderName = formatOrderName(knownOrderName, legacyOrderId);

  const notes: NoteRecord[] = [];
  const tagsAdded: string[] = [];

  let warehouseState: WarehouseState = ports.warehouse ? 'OPEN' : 'NOT_CONNECTED';
  let failedReason: HandoverReason | null = null;
  let failedDetail: string | null = null;

  // Step 1: warehouse.findOrder then warehouse.cancel (no hold, no retries, stop on first error).
  if (ports.warehouse) {
    recorder.setStep('warehouse_cancel');
    recorder.event({
      type: 'step_start',
      at: clock.now(),
      step: 'warehouse_cancel',
      title: 'Find and cancel order at warehouse',
    });
    try {
      const whOrder = await ports.warehouse.findOrder(legacyOrderId);
      if (!whOrder) {
        warehouseState = 'NOT_CONNECTED';
        recorder.event({
          type: 'step_end',
          at: clock.now(),
          step: 'warehouse_cancel',
          result: 'skipped',
          detail: 'Warehouse order not found.',
        });
      } else {
        const cancelRes = await ports.warehouse.cancelOrder(whOrder.id);
        if (cancelRes.status === 'Success') {
          warehouseState = 'CANCELLED';
          recorder.event({
            type: 'step_end',
            at: clock.now(),
            step: 'warehouse_cancel',
            result: 'ok',
            detail: `Cancelled ShipBob order ${whOrder.id}.`,
          });
        } else if (cancelRes.status === 'PartialSuccess') {
          warehouseState = 'PARTIALLY_CANCELLED';
          failedReason = 'WAREHOUSE_PARTIAL_CANCEL';
          failedDetail = `ShipBob cancel returned PartialSuccess for order ${whOrder.id}.`;
          recorder.event({
            type: 'step_end',
            at: clock.now(),
            step: 'warehouse_cancel',
            result: 'failed',
            detail: failedDetail,
          });
        } else {
          failedReason = 'WAREHOUSE_CANCEL_FAILED';
          failedDetail = `ShipBob cancel returned Failure for order ${whOrder.id}.`;
          recorder.event({
            type: 'step_end',
            at: clock.now(),
            step: 'warehouse_cancel',
            result: 'failed',
            detail: failedDetail,
          });
        }
      }
    } catch (err) {
      failedReason = 'WAREHOUSE_CANCEL_FAILED';
      failedDetail = err instanceof Error ? err.message : String(err);
      recorder.event({
        type: 'step_end',
        at: clock.now(),
        step: 'warehouse_cancel',
        result: 'failed',
        detail: failedDetail,
      });
    } finally {
      recorder.setStep(null);
    }
  }

  // Step 2: shopify.orderCancel with refund (no job polling, no refund check, no retries).
  if (failedReason === null) {
    recorder.setStep('shopify_cancel');
    recorder.event({
      type: 'step_start',
      at: clock.now(),
      step: 'shopify_cancel',
      title: 'Cancel order in Shopify with refund',
    });
    try {
      await ports.shopify.cancelOrder({
        orderId: request.order_id,
        reason: request.reason,
        refund: true,
        restock: policy.restock,
        notifyCustomer: policy.notifyCustomer,
        staffNote: `baseline run ${runId}`,
      });
      recorder.event({
        type: 'step_end',
        at: clock.now(),
        step: 'shopify_cancel',
        result: 'ok',
        detail: 'Shopify accepted orderCancel mutation (job not polled, refund not verified).',
      });
    } catch (err) {
      failedReason = 'SHOPIFY_CANCEL_FAILED';
      failedDetail = err instanceof Error ? err.message : String(err);
      recorder.event({
        type: 'step_end',
        at: clock.now(),
        step: 'shopify_cancel',
        result: 'failed',
        detail: failedDetail,
      });
    } finally {
      recorder.setStep(null);
    }
  }

  // Step 3: On failure, Gorgias adds its generic failed-action note and ai_failed_action tag.
  // On success, no internal note is written and AI Agent claims cancelled and refunded.
  let response: ActionResponse;

  if (failedReason !== null) {
    recorder.setStep('gorgias_handover');
    recorder.event({
      type: 'step_start',
      at: clock.now(),
      step: 'gorgias_handover',
      title: 'Record Gorgias failed action handover',
    });
    const noteRecord: NoteRecord = {
      ticketId: request.ticket_id,
      bodyText: BASELINE_FAILURE_NOTE,
      bodyHtml: `<p>${BASELINE_FAILURE_NOTE}</p>`,
      at: clock.now(),
      written: false,
    };
    notes.push(noteRecord);

    try {
      await ports.gorgias.addInternalNote(request.ticket_id, {
        bodyText: noteRecord.bodyText,
        bodyHtml: noteRecord.bodyHtml,
        externalId: runId,
      });
      noteRecord.written = true;
      noteRecord.at = clock.now();
    } catch {
      // Plain action does not retry Gorgias note writes.
    }

    try {
      await ports.gorgias.addTags(request.ticket_id, ['ai_failed_action']);
      tagsAdded.push('ai_failed_action');
    } catch {
      // Plain action does not retry tag writes.
    }

    recorder.event({
      type: 'step_end',
      at: clock.now(),
      step: 'gorgias_handover',
      result: noteRecord.written ? 'ok' : 'failed',
      detail: noteRecord.written
        ? 'Wrote Gorgias generic failure note and tag ai_failed_action.'
        : 'Failed to write Gorgias failure note.',
    });
    recorder.setStep(null);

    response = {
      outcome: 'HANDED_OVER',
      handover_reason: failedReason,
      say_to_shopper: BASELINE_FAILURE_REPLY,
      order_name: knownOrderName,
      shopify: { status: 'UNKNOWN' },
      refund: { status: 'NONE', amount: null, currency: null },
      warehouse: { status: warehouseState },
      safe_to_retry: false,
      check_again_after_seconds: null,
      run_id: runId,
    };
  } else {
    response = {
      outcome: 'CANCELLED_REFUNDED',
      handover_reason: null,
      say_to_shopper: `Your order ${orderName} is cancelled and refunded. You'll get a confirmation email.`,
      order_name: knownOrderName,
      shopify: { status: 'CANCELLED' },
      refund: { status: 'SUCCESS', amount: null, currency: null },
      warehouse: { status: warehouseState },
      safe_to_retry: false,
      check_again_after_seconds: null,
      run_id: runId,
    };
  }

  const endedAt = clock.now();
  recorder.event({ type: 'respond', at: endedAt, outcome: response.outcome, via });

  const trace: Trace = {
    runId,
    mode: 'baseline',
    idempotencyKey,
    request,
    startedAt,
    endedAt,
    events: recorder.events(),
    calls: recorder.calls(),
    responses: [{ at: endedAt, via, response }],
    final: response,
    notes,
    tagsAdded,
  };

  return { response, settled: Promise.resolve(trace) };
}
