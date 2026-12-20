import { formatCents, parseCents } from '../sim/money';
import { buildOutcomeMessage, formatOrderName } from '../core/messages';
import { renderInternalNote } from '../core/note';
import {
  PortError,
  type ActionResponse,
  type CancelRequest,
  type EngineDeps,
  type HandoverReason,
  type Money,
  type NoteRecord,
  type OutcomeCode,
  type RefundState,
  type RunState,
  type ShopifyOrderView,
  type StepResultKind,
  type WarehouseOrderView,
  type WarehouseState,
} from '../core/types';

export interface SafeCancelResult {
  response: ActionResponse;
  notes: NoteRecord[];
  tagsAdded: string[];
}

export interface SafeCancelCallbacks {
  onOrderName?: (name: string) => void;
  onFinalResponseReady?: (response: ActionResponse) => void;
}

const READ_BACKOFF_MS = [300, 900, 1500, 2000];
const NOTE_BACKOFF_MS = [300, 900, 1500, 2000, 2000, 2000, 2000, 2000, 2000];

function isPortError(err: unknown): err is PortError {
  return err instanceof PortError;
}

function summarizeRefunds(
  refunds: ShopifyOrderView['refunds'],
  currency: string,
): { state: RefundState; amount: Money | null; failedError: string | null } {
  let successCents = 0;
  let pendingCents = 0;
  let failedError: string | null = null;

  for (const refund of refunds) {
    for (const tx of refund.transactions) {
      if (tx.kind !== 'REFUND') continue;
      if (tx.status === 'SUCCESS') {
        successCents += parseCents(tx.amount.amount);
      } else if (tx.status === 'PENDING' || tx.status === 'AWAITING_RESPONSE') {
        pendingCents += parseCents(tx.amount.amount);
      } else if (tx.status === 'FAILURE' || tx.status === 'ERROR') {
        failedError = tx.errorCode ?? 'PROCESSING_ERROR';
      }
    }
  }

  if (successCents > 0) {
    return { state: 'SUCCESS', amount: { amount: formatCents(successCents), currency }, failedError: null };
  }
  if (pendingCents > 0) {
    return { state: 'PENDING', amount: { amount: formatCents(pendingCents), currency }, failedError: null };
  }
  if (failedError !== null) {
    return { state: 'FAILED', amount: null, failedError };
  }
  return { state: 'NONE', amount: null, failedError: null };
}

function sumActiveRefundCents(order: ShopifyOrderView): number {
  let cents = 0;
  for (const refund of order.refunds) {
    for (const tx of refund.transactions) {
      if (
        tx.kind === 'REFUND' &&
        (tx.status === 'SUCCESS' || tx.status === 'PENDING' || tx.status === 'AWAITING_RESPONSE')
      ) {
        cents += parseCents(tx.amount.amount);
      }
    }
  }
  return cents;
}

export async function runSafeCancel(
  request: CancelRequest,
  deps: EngineDeps,
  runState: RunState,
  callbacks: SafeCancelCallbacks = {},
): Promise<SafeCancelResult> {
  const { ports, clock, journal, policy, recorder } = deps;
  const runId = runState.runId;
  const legacyOrderId = request.order_id.replace(/^gid:\/\/shopify\/Order\//, '').trim();

  let shopifyOrder: ShopifyOrderView | null = null;
  let shopifyStatus: 'OPEN' | 'CANCELLED' | 'UNKNOWN' = 'UNKNOWN';
  let shopifyJobStatus: string | null = null;
  let shopifyError: string | null = null;

  let warehouseConnected = ports.warehouse !== null;
  let warehouseOrder: WarehouseOrderView | null = null;
  let warehouseState: WarehouseState = ports.warehouse ? 'OPEN' : 'NOT_CONNECTED';
  let warehouseAllCancelledInitially = false;

  const preRunOnHoldIds = new Set<number>();
  const heldByThisRun = new Set<number>();
  const releasedByThisRun = new Set<number>();

  let preRunRefundIds = new Set<string>();
  let preRunRefundedCents = 0;
  let expectedRefundAmount: Money | null = null;
  let refundState: RefundState = 'NONE';
  let refundAmount: Money | null = null;

  const notes: NoteRecord[] = [];
  const tagsAdded: string[] = [];

  async function saveStep(stepId: string, output: unknown): Promise<void> {
    runState.steps[stepId] = output;
    runState.updatedAt = clock.now();
    await journal.put(runState);
  }

  function startStep(step: string, title: string): void {
    recorder.setStep(step);
    recorder.event({ type: 'step_start', at: clock.now(), step, title });
  }

  function endStep(step: string, result: StepResultKind, detail: string): void {
    recorder.event({ type: 'step_end', at: clock.now(), step, result, detail });
    recorder.setStep(null);
  }

  function recordDecision(step: string, detail: string): void {
    recorder.event({ type: 'decision', at: clock.now(), step, detail });
  }

  function recordCompensation(step: string, detail: string): void {
    recorder.event({ type: 'compensation', at: clock.now(), step, detail });
  }

  async function readShopifyOrder(maxAttempts: number): Promise<
    | { ok: true; order: ShopifyOrderView }
    | { ok: false; kind: string; message: string }
  > {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const order = await ports.shopify.getOrder(request.order_id);
        return { ok: true, order };
      } catch (err) {
        if (!isPortError(err)) {
          return { ok: false, kind: 'transient', message: err instanceof Error ? err.message : String(err) };
        }
        if (err.kind === 'not_found' || err.kind === 'auth' || err.kind === 'rejected') {
          return { ok: false, kind: err.kind, message: err.message };
        }
        if (attempt < maxAttempts) {
          const waitMs =
            err.kind === 'throttled'
              ? (err.details.retryAfterMs ?? 1000)
              : (READ_BACKOFF_MS[attempt - 1] ?? 1500);
          await clock.sleep(waitMs);
        } else {
          return { ok: false, kind: err.kind, message: err.message };
        }
      }
    }
    return { ok: false, kind: 'transient', message: 'Shopify order read exhausted retries.' };
  }

  async function findWarehouseOrder(
    referenceId: string,
    maxAttempts: number,
  ): Promise<{ ok: true; order: WarehouseOrderView | null } | { ok: false; kind: string; message: string }> {
    if (!ports.warehouse) {
      return { ok: true, order: null };
    }
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const found = await ports.warehouse.findOrder(referenceId);
        return { ok: true, order: found };
      } catch (err) {
        if (!isPortError(err)) {
          return { ok: false, kind: 'transient', message: err instanceof Error ? err.message : String(err) };
        }
        if (err.kind === 'auth' || err.kind === 'rejected' || err.kind === 'not_found') {
          return { ok: false, kind: err.kind, message: err.message };
        }
        if (attempt < maxAttempts) {
          const waitMs =
            err.kind === 'throttled'
              ? (err.details.retryAfterMs ?? 2000)
              : (READ_BACKOFF_MS[attempt - 1] ?? 1500);
          await clock.sleep(waitMs);
        } else {
          return { ok: false, kind: err.kind, message: err.message };
        }
      }
    }
    return { ok: false, kind: 'transient', message: 'Warehouse lookup exhausted retries.' };
  }

  function syncHeldFromWarehouseOrder(orderView: WarehouseOrderView): void {
    for (const s of orderView.shipments) {
      if (s.status === 'OnHold' && !preRunOnHoldIds.has(s.id)) {
        heldByThisRun.add(s.id);
      } else if (s.status === 'Cancelled' || s.status !== 'OnHold') {
        heldByThisRun.delete(s.id);
      }
    }
  }

  async function releaseHolds(
    step: string,
    referenceId: string,
  ): Promise<{ allReleased: boolean; stillHeld: number[] }> {
    if (!ports.warehouse || heldByThisRun.size === 0) {
      return { allReleased: true, stillHeld: [] };
    }

    let remaining = Array.from(heldByThisRun);
    const maxAttempts = 5;

    for (let attempt = 1; attempt <= maxAttempts && remaining.length > 0; attempt++) {
      try {
        const results = await ports.warehouse.releaseShipments(remaining);
        const still: number[] = [];
        for (const id of remaining) {
          const r = results.find((item) => item.shipmentId === id);
          if (r && r.ok) {
            heldByThisRun.delete(id);
            releasedByThisRun.add(id);
          } else {
            still.push(id);
          }
        }
        remaining = still;
        if (remaining.length === 0) {
          break;
        }
        if (attempt < maxAttempts) {
          await clock.sleep(READ_BACKOFF_MS[attempt - 1] ?? 1500);
        }
      } catch (err) {
        if (isPortError(err) && err.kind === 'unknown_effect') {
          const reRead = await findWarehouseOrder(referenceId, 4);
          if (reRead.ok && reRead.order) {
            warehouseOrder = reRead.order;
            const still: number[] = [];
            for (const id of remaining) {
              const s = reRead.order.shipments.find((item) => item.id === id);
              if (s && s.status === 'OnHold') {
                still.push(id);
              } else {
                heldByThisRun.delete(id);
                releasedByThisRun.add(id);
              }
            }
            remaining = still;
            if (remaining.length === 0) {
              break;
            }
          }
        }
        if (attempt < maxAttempts) {
          const waitMs =
            isPortError(err) && err.kind === 'throttled'
              ? (err.details.retryAfterMs ?? 2000)
              : (READ_BACKOFF_MS[attempt - 1] ?? 1500);
          await clock.sleep(waitMs);
        }
      }
    }

    if (remaining.length > 0) {
      const finalCheck = await findWarehouseOrder(referenceId, 3);
      if (finalCheck.ok && finalCheck.order) {
        warehouseOrder = finalCheck.order;
        remaining = remaining.filter((id) => {
          const s = finalCheck.order!.shipments.find((item) => item.id === id);
          const stillOnHold = s ? s.status === 'OnHold' : true;
          if (!stillOnHold) {
            heldByThisRun.delete(id);
            releasedByThisRun.add(id);
          }
          return stillOnHold;
        });
      }
    }

    if (releasedByThisRun.size > 0) {
      recordCompensation(
        step,
        `Released warehouse hold on shipment ${Array.from(releasedByThisRun).join(', ')}.`,
      );
    }
    if (remaining.length > 0) {
      recordCompensation(
        step,
        `Could not release warehouse hold on shipment ${remaining.join(', ')}; left on hold for team review.`,
      );
    } else if (warehouseOrder) {
      // Reflect released status locally if we didn't re-read after release.
      warehouseOrder = {
        ...warehouseOrder,
        shipments: warehouseOrder.shipments.map((s) =>
          releasedByThisRun.has(s.id) && s.status === 'OnHold'
            ? { ...s, status: 'Processing' }
            : s,
        ),
      };
    }

    return { allReleased: remaining.length === 0, stillHeld: remaining };
  }

  function computeHeldShipmentIds(): number[] {
    const ids = new Set<number>(heldByThisRun);
    if (warehouseOrder) {
      for (const s of warehouseOrder.shipments) {
        if (s.status === 'OnHold' && !preRunOnHoldIds.has(s.id)) {
          ids.add(s.id);
        } else if (s.status === 'Cancelled') {
          ids.delete(s.id);
        }
      }
    }
    return Array.from(ids).sort((a, b) => a - b);
  }

  async function finish(params: {
    outcome: OutcomeCode;
    handoverReason: HandoverReason | null;
    safeToRetry: boolean;
    holdKept?: boolean;
  }): Promise<SafeCancelResult> {
    const orderName = formatOrderName(shopifyOrder?.name ?? null, legacyOrderId);
    const finalHeldIds = computeHeldShipmentIds();
    const holdKept = params.holdKept ?? finalHeldIds.length > 0;

    const msgAmount =
      refundAmount ??
      expectedRefundAmount ??
      (shopifyOrder ? shopifyOrder.total : null);

    const built = buildOutcomeMessage({
      outcome: params.outcome,
      handoverReason: params.handoverReason,
      orderName,
      refundState,
      refundAmount: msgAmount,
      holdKept,
      policy,
    });

    const response: ActionResponse = {
      outcome: params.outcome,
      handover_reason: params.handoverReason,
      say_to_shopper: built.sayToShopper,
      order_name: shopifyOrder?.name ?? null,
      shopify: { status: shopifyStatus },
      refund: {
        status: refundState,
        amount: refundAmount ? refundAmount.amount : null,
        currency: refundAmount ? refundAmount.currency : null,
      },
      warehouse: { status: warehouseState },
      safe_to_retry: params.safeToRetry,
      check_again_after_seconds: null,
      run_id: runId,
    };

    // Signal that the final business response is ready before Step 10 (Gorgias).
    // If the response budget expires while Gorgias is down, the engine answers the shopper
    // immediately with this response while Step 10 continues retrying in the background.
    callbacks.onFinalResponseReady?.(response);

    // Step 10: record internal note and tags in Gorgias.
    startStep('record', 'Write internal note and tags to Gorgias');
    const renderedNote = renderInternalNote({
      runId,
      nowMs: clock.now(),
      orderName,
      response,
      policy,
      shopifyOrder,
      shopifyJobStatus,
      shopifyError,
      warehouseOrder,
      warehouseConnected,
      heldShipmentIds: finalHeldIds,
      releasedShipmentIds: Array.from(releasedByThisRun).sort((a, b) => a - b),
      expectedRefundAmount: msgAmount,
      events: recorder.events(),
    });

    const noteRecord: NoteRecord = {
      ticketId: request.ticket_id,
      bodyText: renderedNote.bodyText,
      bodyHtml: renderedNote.bodyHtml,
      at: clock.now(),
      written: false,
    };
    notes.push(noteRecord);

    const maxNoteAttempts = 10;
    for (let attempt = 1; attempt <= maxNoteAttempts; attempt++) {
      try {
        await ports.gorgias.addInternalNote(request.ticket_id, {
          bodyText: renderedNote.bodyText,
          bodyHtml: renderedNote.bodyHtml,
          externalId: runId,
        });
        noteRecord.written = true;
        noteRecord.at = clock.now();
        break;
      } catch (err) {
        if (isPortError(err) && err.kind === 'unknown_effect') {
          let exists = false;
          for (let checkAttempt = 1; checkAttempt <= 5; checkAttempt++) {
            try {
              exists = await ports.gorgias.hasNote(request.ticket_id, runId);
              break;
            } catch (checkErr) {
              if (checkAttempt < 5) {
                const waitMs =
                  isPortError(checkErr) && checkErr.kind === 'throttled'
                    ? (checkErr.details.retryAfterMs ?? 1000)
                    : (READ_BACKOFF_MS[checkAttempt - 1] ?? 1200);
                await clock.sleep(waitMs);
              }
            }
          }
          if (exists) {
            recordDecision('record', 'Confirmed internal note was already saved in Gorgias; skipping duplicate write.');
            noteRecord.written = true;
            noteRecord.at = clock.now();
            break;
          }
        }

        if (attempt < maxNoteAttempts) {
          const waitMs =
            isPortError(err) && err.kind === 'throttled'
              ? (err.details.retryAfterMs ?? 1000)
              : (NOTE_BACKOFF_MS[attempt - 1] ?? 2000);
          await clock.sleep(waitMs);
        }
      }
    }

    if (built.tags.length > 0) {
      const maxTagAttempts = 6;
      for (let attempt = 1; attempt <= maxTagAttempts; attempt++) {
        try {
          await ports.gorgias.addTags(request.ticket_id, built.tags);
          tagsAdded.push(...built.tags);
          break;
        } catch (err) {
          if (attempt < maxTagAttempts) {
            const waitMs =
              isPortError(err) && err.kind === 'throttled'
                ? (err.details.retryAfterMs ?? 1000)
                : (READ_BACKOFF_MS[attempt - 1] ?? 1500);
            await clock.sleep(waitMs);
          }
        }
      }
    }

    endStep(
      'record',
      noteRecord.written ? 'ok' : 'failed',
      noteRecord.written
        ? `Wrote internal note and ${tagsAdded.length} tags to ticket ${request.ticket_id}.`
        : `Failed to write internal note to ticket ${request.ticket_id}.`,
    );
    await saveStep('record', { written: noteRecord.written, tags: tagsAdded });

    // Step 11: respond
    startStep('respond', 'Build response from verified system states');
    endStep('respond', 'ok', `Final outcome ${response.outcome}${response.handover_reason ? ` (${response.handover_reason})` : ''}.`);
    await saveStep('respond', { outcome: response.outcome, handoverReason: response.handover_reason });

    return { response, notes, tagsAdded };
  }

  async function handleShopifyRefused(step: string, referenceId: string): Promise<SafeCancelResult> {
    shopifyStatus = 'OPEN';
    const currentHeld = computeHeldShipmentIds();

    if (currentHeld.length > 0 && policy.keepHoldWhenShopifyRefuses) {
      warehouseState = 'ON_HOLD';
      recordDecision(
        step,
        `Shopify left the order open. Keeping warehouse hold on shipment ${currentHeld.join(', ')} per policy.`,
      );
      return finish({
        outcome: 'HANDED_OVER',
        handoverReason: 'SHOPIFY_CANCEL_FAILED',
        safeToRetry: false,
        holdKept: true,
      });
    }

    if (currentHeld.length > 0) {
      const released = await releaseHolds(step, referenceId);
      if (released.allReleased) {
        warehouseState = 'OPEN';
        return finish({
          outcome: 'HANDED_OVER',
          handoverReason: 'SHOPIFY_CANCEL_FAILED',
          safeToRetry: true,
          holdKept: false,
        });
      }
      warehouseState = 'ON_HOLD';
      return finish({
        outcome: 'HANDED_OVER',
        handoverReason: 'SHOPIFY_CANCEL_FAILED',
        safeToRetry: false,
        holdKept: true,
      });
    }

    return finish({
      outcome: 'HANDED_OVER',
      handoverReason: 'SHOPIFY_CANCEL_FAILED',
      safeToRetry: true,
      holdKept: false,
    });
  }

  // ---------------------------------------------------------------- Step 1: confirm
  startStep('confirm', 'Check shopper confirmation');
  if (!request.shopper_confirmed) {
    endStep('confirm', 'stopped', 'Shopper has not confirmed the cancellation.');
    await saveStep('confirm', { confirmed: false });
    return finish({
      outcome: 'HANDED_OVER',
      handoverReason: 'NOT_CONFIRMED',
      safeToRetry: true,
      holdKept: false,
    });
  }
  endStep('confirm', 'ok', 'Shopper confirmed the cancellation.');
  await saveStep('confirm', { confirmed: true });

  // ---------------------------------------------------------------- Step 2: read_order
  startStep('read_order', 'Read order from Shopify');
  const readRes = await readShopifyOrder(3);
  if (!readRes.ok) {
    shopifyStatus = 'UNKNOWN';
    if (readRes.kind === 'not_found') {
      endStep('read_order', 'stopped', `Order ${request.order_id} was not found in Shopify.`);
      await saveStep('read_order', { found: false });
      return finish({
        outcome: 'HANDED_OVER',
        handoverReason: 'IDENTITY_MISMATCH',
        safeToRetry: true,
        holdKept: false,
      });
    }
    endStep('read_order', 'failed', `Could not read Shopify order: ${readRes.message}`);
    await saveStep('read_order', { error: readRes.message });
    return finish({
      outcome: 'HANDED_OVER',
      handoverReason: 'DEPENDENCY_DOWN',
      safeToRetry: true,
      holdKept: false,
    });
  }

  shopifyOrder = readRes.order;
  shopifyStatus = shopifyOrder.cancelledAt ? 'CANCELLED' : 'OPEN';
  callbacks.onOrderName?.(shopifyOrder.name);
  preRunRefundIds = new Set(shopifyOrder.refunds.map((r) => r.id));
  preRunRefundedCents = sumActiveRefundCents(shopifyOrder);
  const initialRemainingCents = Math.max(0, parseCents(shopifyOrder.total.amount) - preRunRefundedCents);
  expectedRefundAmount = {
    amount: formatCents(initialRemainingCents),
    currency: shopifyOrder.total.currency,
  };

  const orderEmail = (shopifyOrder.email ?? '').trim().toLowerCase();
  const ticketEmail = request.customer_email.trim().toLowerCase();
  if (!orderEmail || orderEmail !== ticketEmail) {
    endStep('read_order', 'stopped', 'Ticket customer email does not match the Shopify order email.');
    await saveStep('read_order', { name: shopifyOrder.name, emailMatch: false });
    return finish({
      outcome: 'HANDED_OVER',
      handoverReason: 'IDENTITY_MISMATCH',
      safeToRetry: true,
      holdKept: false,
    });
  }

  if (shopifyOrder.cancelledAt !== null) {
    const existingRefund = summarizeRefunds(shopifyOrder.refunds, shopifyOrder.total.currency);
    refundState = existingRefund.state;
    refundAmount = existingRefund.amount;
    endStep('read_order', 'stopped', `Order ${shopifyOrder.name} was already cancelled in Shopify.`);
    await saveStep('read_order', { name: shopifyOrder.name, alreadyCancelled: true });
    return finish({
      outcome: 'ALREADY_CANCELLED',
      handoverReason: null,
      safeToRetry: false,
      holdKept: false,
    });
  }

  if (
    shopifyOrder.fulfillmentStatus === 'FULFILLED' ||
    shopifyOrder.fulfillmentStatus === 'PARTIALLY_FULFILLED'
  ) {
    endStep(
      'read_order',
      'stopped',
      `Order ${shopifyOrder.name} fulfillment status is ${shopifyOrder.fulfillmentStatus}.`,
    );
    await saveStep('read_order', { name: shopifyOrder.name, shipped: true });
    return finish({
      outcome: 'NOT_CANCELLABLE_SHIPPED',
      handoverReason: null,
      safeToRetry: false,
      holdKept: false,
    });
  }

  if (
    policy.refundCap !== null &&
    shopifyOrder.total.currency === policy.refundCap.currency &&
    parseCents(shopifyOrder.total.amount) > parseCents(policy.refundCap.amount)
  ) {
    endStep(
      'read_order',
      'stopped',
      `Order total ${shopifyOrder.total.amount} ${shopifyOrder.total.currency} exceeds refund cap ${policy.refundCap.amount} ${policy.refundCap.currency}.`,
    );
    await saveStep('read_order', { name: shopifyOrder.name, overCap: true });
    return finish({
      outcome: 'HANDED_OVER',
      handoverReason: 'REFUND_CAP',
      safeToRetry: false,
      holdKept: false,
    });
  }

  endStep('read_order', 'ok', `Verified order ${shopifyOrder.name} (${shopifyOrder.total.amount} ${shopifyOrder.total.currency}).`);
  await saveStep('read_order', { name: shopifyOrder.name, legacyId: shopifyOrder.legacyId });

  // ---------------------------------------------------------------- Step 3: find_warehouse
  startStep('find_warehouse', 'Find order at warehouse');
  if (!ports.warehouse) {
    warehouseConnected = false;
    warehouseState = 'NOT_CONNECTED';
    endStep('find_warehouse', 'skipped', 'No warehouse is connected for this store.');
    await saveStep('find_warehouse', { connected: false });
  } else {
    const whRes = await findWarehouseOrder(shopifyOrder.legacyId, 3);
    if (!whRes.ok) {
      endStep('find_warehouse', 'failed', `Warehouse lookup failed: ${whRes.message}`);
      await saveStep('find_warehouse', { error: whRes.message });
      return finish({
        outcome: 'HANDED_OVER',
        handoverReason: 'DEPENDENCY_DOWN',
        safeToRetry: true,
        holdKept: false,
      });
    }

    if (!whRes.order) {
      warehouseConnected = false;
      warehouseState = 'NOT_CONNECTED';
      endStep('find_warehouse', 'skipped', 'Order does not exist in ShipBob; continuing without warehouse steps.');
      await saveStep('find_warehouse', { connected: false });
    } else {
      warehouseOrder = whRes.order;
      for (const s of warehouseOrder.shipments) {
        if (s.status === 'OnHold') {
          preRunOnHoldIds.add(s.id);
        }
      }

      const tooLateShipment = warehouseOrder.shipments.find(
        (s) => policy.tooLateStatuses.includes(s.status) || s.statusDetails.includes('Packed'),
      );
      if (tooLateShipment) {
        warehouseState = tooLateShipment.status === 'Completed' ? 'SHIPPED' : 'IN_FULFILLMENT';
        endStep(
          'find_warehouse',
          'stopped',
          `Shipment ${tooLateShipment.id} is already past cancellation (${tooLateShipment.status}).`,
        );
        await saveStep('find_warehouse', { orderId: warehouseOrder.id, tooLate: true });
        return finish({
          outcome: 'NOT_CANCELLABLE_AT_WAREHOUSE',
          handoverReason: null,
          safeToRetry: false,
          holdKept: false,
        });
      }

      const exceptionShipment = warehouseOrder.shipments.find((s) => s.status === 'Exception');
      if (exceptionShipment) {
        warehouseState = 'OPEN';
        endStep(
          'find_warehouse',
          'stopped',
          `Shipment ${exceptionShipment.id} is in Exception status.`,
        );
        await saveStep('find_warehouse', { orderId: warehouseOrder.id, exception: true });
        return finish({
          outcome: 'HANDED_OVER',
          handoverReason: 'WAREHOUSE_EXCEPTION',
          safeToRetry: false,
          holdKept: false,
        });
      }

      if (
        warehouseOrder.shipments.length === 0 ||
        warehouseOrder.shipments.every((s) => s.status === 'Cancelled')
      ) {
        warehouseAllCancelledInitially = true;
        warehouseState = 'CANCELLED';
        endStep('find_warehouse', 'ok', `ShipBob order ${warehouseOrder.id} shipments are already cancelled.`);
        await saveStep('find_warehouse', { orderId: warehouseOrder.id, allCancelled: true });
      } else {
        warehouseState = 'OPEN';
        endStep(
          'find_warehouse',
          'ok',
          `Found ShipBob order ${warehouseOrder.id} with ${warehouseOrder.shipments.length} shipment(s).`,
        );
        await saveStep('find_warehouse', { orderId: warehouseOrder.id, shipments: warehouseOrder.shipments.length });
      }
    }
  }

  // ---------------------------------------------------------------- Step 4: hold
  if (warehouseConnected && warehouseOrder && !warehouseAllCancelledInitially && ports.warehouse) {
    startStep('hold', 'Place warehouse shipments on hold');
    let toHold = warehouseOrder.shipments
      .filter((s) => s.status !== 'Cancelled' && s.status !== 'OnHold')
      .map((s) => s.id);

    let tooLateDetected = false;
    let holdErrorMessage: string | null = null;

    for (let attempt = 1; attempt <= 3 && toHold.length > 0; attempt++) {
      try {
        const results = await ports.warehouse.holdShipments(toHold);
        for (const r of results) {
          if (r.ok && !preRunOnHoldIds.has(r.shipmentId)) {
            heldByThisRun.add(r.shipmentId);
          }
        }

        const packedOrShipped = results.find(
          (r) => !r.ok && (r.code === 'SHIPMENT_ALREADY_PACKED' || r.code === 'SHIPMENT_SHIPPED'),
        );
        if (packedOrShipped) {
          tooLateDetected = true;
          holdErrorMessage = packedOrShipped.message ?? packedOrShipped.code ?? 'Shipment already packed.';
          break;
        }

        const failed = results.filter((r) => !r.ok);
        if (failed.length === 0) {
          toHold = [];
          break;
        }

        holdErrorMessage = failed[0]?.message ?? failed[0]?.code ?? 'Shipment hold failed.';
        const reRead = await findWarehouseOrder(shopifyOrder.legacyId, 3);
        if (reRead.ok && reRead.order) {
          warehouseOrder = reRead.order;
          syncHeldFromWarehouseOrder(warehouseOrder);
          const nowTooLate = warehouseOrder.shipments.find(
            (s) => policy.tooLateStatuses.includes(s.status) || s.statusDetails.includes('Packed'),
          );
          if (nowTooLate) {
            tooLateDetected = true;
            break;
          }
          toHold = warehouseOrder.shipments
            .filter((s) => s.status !== 'Cancelled' && s.status !== 'OnHold')
            .map((s) => s.id);
        }

        if (toHold.length > 0 && attempt < 3) {
          await clock.sleep(READ_BACKOFF_MS[attempt - 1] ?? 900);
        }
      } catch (err) {
        holdErrorMessage = err instanceof Error ? err.message : String(err);

        if (isPortError(err) && err.kind === 'throttled') {
          if (attempt < 3) {
            await clock.sleep(err.details.retryAfterMs ?? 2000);
            continue;
          }
          break;
        }

        // unknown_effect or transient: read warehouse order first to see which shipments are now OnHold.
        const reRead = await findWarehouseOrder(shopifyOrder.legacyId, 3);
        if (reRead.ok && reRead.order) {
          warehouseOrder = reRead.order;
          syncHeldFromWarehouseOrder(warehouseOrder);
          const nowTooLate = warehouseOrder.shipments.find(
            (s) => policy.tooLateStatuses.includes(s.status) || s.statusDetails.includes('Packed'),
          );
          if (nowTooLate) {
            tooLateDetected = true;
            break;
          }
          toHold = warehouseOrder.shipments
            .filter((s) => s.status !== 'Cancelled' && s.status !== 'OnHold')
            .map((s) => s.id);
          if (toHold.length === 0) {
            recordDecision('hold', 'Confirmed via warehouse read that all shipments are now on hold.');
            break;
          }
        }

        if (attempt < 3) {
          await clock.sleep(READ_BACKOFF_MS[attempt - 1] ?? 900);
        }
      }
    }

    if (tooLateDetected) {
      const latestCheck = await findWarehouseOrder(shopifyOrder.legacyId, 2);
      if (latestCheck.ok && latestCheck.order) {
        warehouseOrder = latestCheck.order;
        syncHeldFromWarehouseOrder(warehouseOrder);
      }
      const released = await releaseHolds('hold', shopifyOrder.legacyId);
      if (released.allReleased) {
        warehouseState = 'IN_FULFILLMENT';
        endStep('hold', 'compensated', `Shipment is already packed or shipped (${holdErrorMessage ?? 'too late'}).`);
        await saveStep('hold', { tooLate: true, released: Array.from(releasedByThisRun) });
        return finish({
          outcome: 'NOT_CANCELLABLE_AT_WAREHOUSE',
          handoverReason: null,
          safeToRetry: false,
          holdKept: false,
        });
      }
      warehouseState = 'ON_HOLD';
      endStep('hold', 'failed', 'Shipment is packed, and temporary hold could not be released on sibling shipment.');
      await saveStep('hold', { tooLate: true, stillHeld: released.stillHeld });
      return finish({
        outcome: 'HANDED_OVER',
        handoverReason: 'STATE_UNKNOWN',
        safeToRetry: false,
        holdKept: true,
      });
    }

    if (toHold.length > 0) {
      // Do one final check in case the last call was unknown_effect and actually took effect.
      const finalRead = await findWarehouseOrder(shopifyOrder.legacyId, 3);
      if (finalRead.ok && finalRead.order) {
        warehouseOrder = finalRead.order;
        syncHeldFromWarehouseOrder(warehouseOrder);
        toHold = warehouseOrder.shipments
          .filter((s) => s.status !== 'Cancelled' && s.status !== 'OnHold')
          .map((s) => s.id);
      }

      if (toHold.length > 0) {
        const released = await releaseHolds('hold', shopifyOrder.legacyId);
        if (released.allReleased) {
          warehouseState = 'OPEN';
          endStep('hold', 'failed', `Could not hold all shipments: ${holdErrorMessage ?? 'warehouse error'}.`);
          await saveStep('hold', { held: false, error: holdErrorMessage });
          return finish({
            outcome: 'HANDED_OVER',
            handoverReason: 'DEPENDENCY_DOWN',
            safeToRetry: true,
            holdKept: false,
          });
        }
        warehouseState = 'ON_HOLD';
        endStep('hold', 'failed', 'Hold failed partially and remaining holds could not be released.');
        await saveStep('hold', { held: false, stillHeld: released.stillHeld });
        return finish({
          outcome: 'HANDED_OVER',
          handoverReason: 'STATE_UNKNOWN',
          safeToRetry: false,
          holdKept: true,
        });
      }
    }

    // Update local warehouse order view so note rendering has accurate OnHold states.
    warehouseOrder = {
      ...warehouseOrder,
      shipments: warehouseOrder.shipments.map((s) =>
        heldByThisRun.has(s.id) ? { ...s, status: 'OnHold' } : s,
      ),
    };
    warehouseState = 'ON_HOLD';
    endStep(
      'hold',
      'ok',
      heldByThisRun.size > 0
        ? `Placed shipment ${Array.from(heldByThisRun).join(', ')} on hold.`
        : 'All active shipments were already on hold.',
    );
    await saveStep('hold', { heldShipmentIds: Array.from(heldByThisRun) });
  }

  // ---------------------------------------------------------------- Step 5: cancel_shopify
  startStep('cancel_shopify', 'Cancel order in Shopify');
  let cancelJobId: string | null = null;
  let alreadyConfirmedCancelled = false;
  let throttleRetries = 0;
  let ambiguousRetries = 0;

  while (true) {
    try {
      const cancelRes = await ports.shopify.cancelOrder({
        orderId: shopifyOrder.id,
        reason: request.reason,
        refund: true,
        restock: policy.restock,
        notifyCustomer: policy.notifyCustomer,
        staffNote: `stop-safely run ${runId}`,
      });
      cancelJobId = cancelRes.jobId;
      shopifyJobStatus = 'STARTED';
      endStep('cancel_shopify', 'ok', `Started Shopify cancel job ${cancelJobId}.`);
      await saveStep('cancel_shopify', { jobId: cancelJobId });
      break;
    } catch (err) {
      if (!isPortError(err)) {
        shopifyError = err instanceof Error ? err.message : String(err);
        endStep('cancel_shopify', 'failed', shopifyError);
        return handleShopifyRefused('cancel_shopify', shopifyOrder.legacyId);
      }

      if (err.kind === 'rejected') {
        const lower = err.message.toLowerCase();
        if (lower.includes('already') && lower.includes('cancel')) {
          const check = await readShopifyOrder(3);
          if (check.ok && check.order.cancelledAt !== null) {
            shopifyOrder = check.order;
            shopifyStatus = 'CANCELLED';
            alreadyConfirmedCancelled = true;
            recordDecision('cancel_shopify', 'Shopify reported order already cancelled; confirmed via order read.');
            endStep('cancel_shopify', 'ok', 'Order confirmed cancelled in Shopify.');
            await saveStep('cancel_shopify', { confirmedViaRead: true });
            break;
          }
        }
        shopifyError = err.message;
        endStep('cancel_shopify', 'stopped', `Shopify refused cancellation: ${err.message}`);
        await saveStep('cancel_shopify', { rejected: err.message });
        return handleShopifyRefused('cancel_shopify', shopifyOrder.legacyId);
      }

      if (err.kind === 'throttled') {
        if (throttleRetries < 2) {
          throttleRetries++;
          await clock.sleep(err.details.retryAfterMs ?? 1000);
          continue;
        }
        shopifyError = err.message;
        endStep('cancel_shopify', 'failed', `Shopify throttled cancellation: ${err.message}`);
        return handleShopifyRefused('cancel_shopify', shopifyOrder.legacyId);
      }

      if (err.kind === 'unknown_effect' || err.kind === 'transient') {
        recordDecision(
          'cancel_shopify',
          `Ambiguous Shopify response (${err.message}); re-reading order state for up to 6 seconds before deciding.`,
        );
        let sawOpenOrder = false;

        for (let sec = 0; sec <= 6; sec++) {
          const check = await readShopifyOrder(2);
          if (check.ok) {
            shopifyOrder = check.order;
            if (check.order.cancelledAt !== null) {
              shopifyStatus = 'CANCELLED';
              alreadyConfirmedCancelled = true;
              break;
            }
            sawOpenOrder = true;
          }
          if (sec < 6) {
            await clock.sleep(1000);
          }
        }

        if (alreadyConfirmedCancelled) {
          recordDecision('cancel_shopify', 'Order is now cancelled in Shopify; skipping retry and job polling.');
          endStep('cancel_shopify', 'ok', 'Confirmed Shopify cancellation via order read.');
          await saveStep('cancel_shopify', { confirmedViaRead: true });
          break;
        }

        if (sawOpenOrder) {
          if (ambiguousRetries < 1) {
            ambiguousRetries++;
            recordDecision('cancel_shopify', 'Order is still open after re-reads; calling orderCancel once more.');
            continue;
          }
          shopifyError = err.message;
          endStep('cancel_shopify', 'failed', `Shopify order remained open after retry: ${err.message}`);
          return handleShopifyRefused('cancel_shopify', shopifyOrder.legacyId);
        }

        // Could not even read Shopify to determine whether cancel took effect.
        shopifyStatus = 'UNKNOWN';
        shopifyError = err.message;
        endStep('cancel_shopify', 'unknown', 'Shopify state could not be verified after ambiguous cancel response.');
        return finish({
          outcome: 'HANDED_OVER',
          handoverReason: 'STATE_UNKNOWN',
          safeToRetry: false,
          holdKept: computeHeldShipmentIds().length > 0,
        });
      }

      shopifyError = err.message;
      endStep('cancel_shopify', 'failed', `Shopify cancel failed: ${err.message}`);
      return handleShopifyRefused('cancel_shopify', shopifyOrder.legacyId);
    }
  }

  // ---------------------------------------------------------------- Step 6: confirm_cancel
  if (!alreadyConfirmedCancelled && cancelJobId) {
    startStep('confirm_cancel', 'Poll Shopify cancel job');
    const pollDeadline = clock.now() + 120_000;
    let jobConfirmed = false;

    while (true) {
      await clock.sleep(1000);

      try {
        const job = await ports.shopify.getCancelJob(cancelJobId);
        shopifyJobStatus = job.status;

        if (job.status === 'SUCCEEDED') {
          shopifyStatus = 'CANCELLED';
          jobConfirmed = true;
          endStep('confirm_cancel', 'ok', `Shopify cancel job ${cancelJobId} succeeded.`);
          await saveStep('confirm_cancel', { status: 'SUCCEEDED' });
          break;
        }

        if (job.status === 'FAILED') {
          shopifyError = job.errors[0]?.message ?? 'Shopify cancel job failed.';
          const check = await readShopifyOrder(3);
          if (check.ok && check.order.cancelledAt !== null) {
            shopifyOrder = check.order;
            shopifyStatus = 'CANCELLED';
            jobConfirmed = true;
            endStep('confirm_cancel', 'ok', 'Cancel job reported failure, but order read confirmed cancellation.');
            break;
          }
          endStep('confirm_cancel', 'failed', `Shopify cancel job failed: ${shopifyError}`);
          await saveStep('confirm_cancel', { status: 'FAILED', error: shopifyError });
          return handleShopifyRefused('confirm_cancel', shopifyOrder.legacyId);
        }

        if (clock.now() >= pollDeadline) {
          const check = await readShopifyOrder(2);
          if (check.ok && check.order.cancelledAt !== null) {
            shopifyOrder = check.order;
            shopifyStatus = 'CANCELLED';
            jobConfirmed = true;
            endStep('confirm_cancel', 'ok', 'Order read confirmed cancellation at polling limit.');
            break;
          }
          shopifyStatus = 'UNKNOWN';
          endStep('confirm_cancel', 'unknown', 'Shopify cancel job did not finish within 120 seconds.');
          return finish({
            outcome: 'HANDED_OVER',
            handoverReason: 'STATE_UNKNOWN',
            safeToRetry: false,
            holdKept: computeHeldShipmentIds().length > 0,
          });
        }
      } catch (err) {
        if (clock.now() >= pollDeadline) {
          const check = await readShopifyOrder(2);
          if (check.ok && check.order.cancelledAt !== null) {
            shopifyOrder = check.order;
            shopifyStatus = 'CANCELLED';
            jobConfirmed = true;
            endStep('confirm_cancel', 'ok', 'Order read confirmed cancellation after job polling errors.');
            break;
          }
          shopifyStatus = 'UNKNOWN';
          shopifyError = err instanceof Error ? err.message : String(err);
          endStep('confirm_cancel', 'unknown', `Could not confirm cancel job: ${shopifyError}`);
          return finish({
            outcome: 'HANDED_OVER',
            handoverReason: 'STATE_UNKNOWN',
            safeToRetry: false,
            holdKept: computeHeldShipmentIds().length > 0,
          });
        }

        if (isPortError(err) && err.kind === 'throttled') {
          await clock.sleep(err.details.retryAfterMs ?? 1000);
        } else if (isPortError(err) && (err.kind === 'transient' || err.kind === 'unknown_effect')) {
          // Next loop iteration sleeps 1s before polling again.
        } else {
          const check = await readShopifyOrder(2);
          if (check.ok && check.order.cancelledAt !== null) {
            shopifyOrder = check.order;
            shopifyStatus = 'CANCELLED';
            jobConfirmed = true;
            endStep('confirm_cancel', 'ok', 'Order read confirmed cancellation.');
            break;
          }
          shopifyStatus = 'UNKNOWN';
          shopifyError = err instanceof Error ? err.message : String(err);
          endStep('confirm_cancel', 'unknown', `Cancel job check failed: ${shopifyError}`);
          return finish({
            outcome: 'HANDED_OVER',
            handoverReason: 'STATE_UNKNOWN',
            safeToRetry: false,
            holdKept: computeHeldShipmentIds().length > 0,
          });
        }
      }
    }

    if (!jobConfirmed) {
      shopifyStatus = 'UNKNOWN';
      return finish({
        outcome: 'HANDED_OVER',
        handoverReason: 'STATE_UNKNOWN',
        safeToRetry: false,
        holdKept: computeHeldShipmentIds().length > 0,
      });
    }
  }

  // ---------------------------------------------------------------- Step 7: verify_refund
  startStep('verify_refund', 'Verify refund transaction in Shopify');
  let refundVerified = false;
  let needsRepair = false;

  const verifyRes = await readShopifyOrder(4);
  if (!verifyRes.ok) {
    refundVerified = false;
    endStep('verify_refund', 'unknown', `Could not verify refund in Shopify: ${verifyRes.message}`);
    await saveStep('verify_refund', { verified: false });
  } else {
    shopifyOrder = verifyRes.order;
    shopifyStatus = shopifyOrder.cancelledAt ? 'CANCELLED' : shopifyStatus;
    const newRefunds = shopifyOrder.refunds.filter((r) => !preRunRefundIds.has(r.id));
    const summary = summarizeRefunds(newRefunds, shopifyOrder.total.currency);

    if (summary.state === 'SUCCESS') {
      refundState = 'SUCCESS';
      refundAmount = summary.amount ?? expectedRefundAmount;
      refundVerified = true;
      endStep('verify_refund', 'ok', `Verified SUCCESS refund of ${refundAmount?.amount ?? '0.00'} ${shopifyOrder.total.currency}.`);
    } else if (summary.state === 'PENDING') {
      refundState = 'PENDING';
      refundAmount = summary.amount ?? expectedRefundAmount;
      refundVerified = true;
      endStep('verify_refund', 'ok', `Verified PENDING refund of ${refundAmount?.amount ?? '0.00'} ${shopifyOrder.total.currency}.`);
    } else if (parseCents(expectedRefundAmount.amount) === 0) {
      refundState = 'SUCCESS';
      refundAmount = expectedRefundAmount;
      refundVerified = true;
      endStep('verify_refund', 'ok', 'No additional refund amount was required.');
    } else {
      refundVerified = true;
      needsRepair = true;
      const reasonText = summary.failedError
        ? `Refund transaction failed (${summary.failedError}); repairing with idempotent refundCreate.`
        : 'No completed or pending refund found; repairing with idempotent refundCreate.';
      endStep('verify_refund', 'failed', reasonText);
    }
    await saveStep('verify_refund', { refundState, needsRepair });
  }

  // ---------------------------------------------------------------- Step 8: repair_refund
  if (needsRepair && expectedRefundAmount && parseCents(expectedRefundAmount.amount) > 0) {
    startStep('repair_refund', 'Create idempotent repair refund in Shopify');
    let repaired = false;

    for (let n = 1; n <= 2 && !repaired; n++) {
      const idempotencyKey = `refund:${runId}:${n}`;
      let keyExhausted = false;
      let transactionFailed = false;

      for (let attempt = 1; attempt <= 4; attempt++) {
        try {
          const created = await ports.shopify.createRefund({
            orderId: shopifyOrder.id,
            amount: expectedRefundAmount,
            idempotencyKey,
            note: `stop-safely run ${runId}`,
            notify: policy.notifyCustomer,
          });
          const summary = summarizeRefunds([created], shopifyOrder.total.currency);
          if (summary.state === 'SUCCESS') {
            refundState = 'SUCCESS';
            refundAmount = summary.amount ?? expectedRefundAmount;
            repaired = true;
            break;
          }
          if (summary.state === 'PENDING') {
            refundState = 'PENDING';
            refundAmount = summary.amount ?? expectedRefundAmount;
            repaired = true;
            break;
          }
          // Refund created, but its transaction ended FAILURE/ERROR.
          transactionFailed = true;
          shopifyError = summary.failedError ?? 'Refund transaction failed.';
          break;
        } catch (err) {
          if (isPortError(err) && err.kind === 'throttled') {
            if (attempt < 4) {
              await clock.sleep(err.details.retryAfterMs ?? 1000);
              continue;
            }
            keyExhausted = true;
            shopifyError = err.message;
            break;
          }
          if (isPortError(err) && (err.kind === 'unknown_effect' || err.kind === 'transient')) {
            if (attempt < 4) {
              recordDecision(
                'repair_refund',
                `Retrying refundCreate with the same idempotency key ${idempotencyKey} after ${err.kind}.`,
              );
              await clock.sleep(READ_BACKOFF_MS[attempt - 1] ?? 1500);
              continue;
            }
            keyExhausted = true;
            shopifyError = err.message;
            break;
          }
          // rejected / auth / not_found
          shopifyError = err instanceof Error ? err.message : String(err);
          refundState = 'FAILED';
          keyExhausted = false;
          break;
        }
      }

      if (repaired) {
        break;
      }

      if (keyExhausted) {
        // Re-read Shopify order to verify whether an unknown_effect refund actually succeeded.
        const postRead = await readShopifyOrder(4);
        if (postRead.ok) {
          shopifyOrder = postRead.order;
          const newRefunds = shopifyOrder.refunds.filter((r) => !preRunRefundIds.has(r.id));
          const summary = summarizeRefunds(newRefunds, shopifyOrder.total.currency);
          if (summary.state === 'SUCCESS' || summary.state === 'PENDING') {
            refundState = summary.state;
            refundAmount = summary.amount ?? expectedRefundAmount;
            repaired = true;
            recordDecision(
              'repair_refund',
              `Verified via order read that repair refund ${refundState} landed.`,
            );
            break;
          }
        }
        refundState = 'FAILED';
        break;
      }

      if (transactionFailed) {
        if (n < 2) {
          recordDecision('repair_refund', `Refund transaction failed on key ${idempotencyKey}; trying once more with key refund:${runId}:${n + 1}.`);
          continue;
        }
        refundState = 'FAILED';
        break;
      }

      if (refundState === 'FAILED') {
        break;
      }
    }

    // Refresh order view so the internal note lists all refund attempts and errors accurately.
    const refreshAfterRepair = await readShopifyOrder(2);
    if (refreshAfterRepair.ok) {
      shopifyOrder = refreshAfterRepair.order;
    }

    if (repaired) {
      endStep('repair_refund', 'ok', `Repair refund finished with status ${refundState}.`);
    } else {
      refundState = 'FAILED';
      refundAmount = null;
      endStep('repair_refund', 'failed', `Repair refund failed (${shopifyError ?? 'gateway failure'}); continuing to cancel warehouse.`);
    }
    await saveStep('repair_refund', { refundState });
  }

  // ---------------------------------------------------------------- Step 9: cancel_warehouse
  let warehouseCancelOutcome: 'OK' | 'PARTIAL' | 'FAILED' = 'OK';

  if (warehouseConnected && warehouseOrder && !warehouseAllCancelledInitially && ports.warehouse) {
    startStep('cancel_warehouse', 'Cancel order at warehouse');
    let ambiguousRetries = 0;
    let throttleRetries = 0;

    while (true) {
      try {
        const cancelRes = await ports.warehouse.cancelOrder(warehouseOrder.id);
        if (cancelRes.status === 'Success') {
          warehouseOrder = {
            ...warehouseOrder,
            status: 'Cancelled',
            shipments: warehouseOrder.shipments.map((s) => ({ ...s, status: 'Cancelled' })),
          };
          heldByThisRun.clear();
          warehouseState = 'CANCELLED';
          warehouseCancelOutcome = 'OK';
          endStep('cancel_warehouse', 'ok', `Cancelled ShipBob order ${warehouseOrder.id}.`);
          break;
        }

        if (cancelRes.status === 'PartialSuccess') {
          const check = await findWarehouseOrder(shopifyOrder.legacyId, 3);
          if (check.ok && check.order) {
            warehouseOrder = check.order;
            syncHeldFromWarehouseOrder(warehouseOrder);
          } else {
            const okIds = new Set(cancelRes.shipments.filter((s) => s.ok).map((s) => s.shipmentId));
            warehouseOrder = {
              ...warehouseOrder,
              shipments: warehouseOrder.shipments.map((s) =>
                okIds.has(s.id) ? { ...s, status: 'Cancelled' } : s,
              ),
            };
            for (const id of okIds) {
              heldByThisRun.delete(id);
            }
          }
          const anyCancelled = warehouseOrder.shipments.some((s) => s.status === 'Cancelled');
          warehouseState = anyCancelled ? 'PARTIALLY_CANCELLED' : 'ON_HOLD';
          warehouseCancelOutcome = 'PARTIAL';
          endStep(
            'cancel_warehouse',
            'failed',
            `Warehouse partially cancelled order ${warehouseOrder.id}; keeping hold on remaining shipment ${computeHeldShipmentIds().join(', ')}.`,
          );
          break;
        }

        // Failure
        const check = await findWarehouseOrder(shopifyOrder.legacyId, 3);
        if (check.ok && check.order) {
          warehouseOrder = check.order;
          syncHeldFromWarehouseOrder(warehouseOrder);
          if (warehouseOrder.shipments.every((s) => s.status === 'Cancelled')) {
            heldByThisRun.clear();
            warehouseState = 'CANCELLED';
            warehouseCancelOutcome = 'OK';
            endStep('cancel_warehouse', 'ok', 'Confirmed via warehouse read that all shipments are cancelled.');
            break;
          }
        }

        if (ambiguousRetries < 1) {
          ambiguousRetries++;
          recordDecision('cancel_warehouse', 'Warehouse cancel returned Failure; retrying cancel once more.');
          await clock.sleep(300);
          continue;
        }

        warehouseState = 'ON_HOLD';
        warehouseCancelOutcome = 'FAILED';
        endStep(
          'cancel_warehouse',
          'failed',
          `Warehouse cancel failed; keeping hold on shipment ${computeHeldShipmentIds().join(', ')}.`,
        );
        break;
      } catch (err) {
        if (isPortError(err) && err.kind === 'throttled') {
          if (throttleRetries < 2) {
            throttleRetries++;
            await clock.sleep(err.details.retryAfterMs ?? 2000);
            continue;
          }
          const check = await findWarehouseOrder(shopifyOrder.legacyId, 3);
          if (check.ok && check.order) {
            warehouseOrder = check.order;
            syncHeldFromWarehouseOrder(warehouseOrder);
            if (warehouseOrder.shipments.every((s) => s.status === 'Cancelled')) {
              heldByThisRun.clear();
              warehouseState = 'CANCELLED';
              warehouseCancelOutcome = 'OK';
              endStep('cancel_warehouse', 'ok', 'Confirmed via warehouse read that all shipments are cancelled.');
              break;
            }
          }
          warehouseState = 'ON_HOLD';
          warehouseCancelOutcome = 'FAILED';
          endStep('cancel_warehouse', 'failed', 'Warehouse remained throttled; keeping hold on shipments.');
          break;
        }

        // unknown_effect or transient: read warehouse order before retrying.
        const check = await findWarehouseOrder(shopifyOrder.legacyId, 3);
        if (check.ok && check.order) {
          warehouseOrder = check.order;
          syncHeldFromWarehouseOrder(warehouseOrder);
          if (warehouseOrder.shipments.every((s) => s.status === 'Cancelled')) {
            heldByThisRun.clear();
            warehouseState = 'CANCELLED';
            warehouseCancelOutcome = 'OK';
            recordDecision('cancel_warehouse', 'Confirmed via warehouse read that cancellation succeeded before error.');
            endStep('cancel_warehouse', 'ok', `Confirmed ShipBob order ${warehouseOrder.id} is cancelled.`);
            break;
          }
        }

        if (ambiguousRetries < 1) {
          ambiguousRetries++;
          recordDecision('cancel_warehouse', 'Warehouse shipments still open after error; calling cancel once more.');
          await clock.sleep(300);
          continue;
        }

        const finalCheck = await findWarehouseOrder(shopifyOrder.legacyId, 2);
        if (finalCheck.ok && finalCheck.order) {
          warehouseOrder = finalCheck.order;
          syncHeldFromWarehouseOrder(warehouseOrder);
          if (warehouseOrder.shipments.every((s) => s.status === 'Cancelled')) {
            heldByThisRun.clear();
            warehouseState = 'CANCELLED';
            warehouseCancelOutcome = 'OK';
            endStep('cancel_warehouse', 'ok', `Confirmed ShipBob order ${warehouseOrder.id} is cancelled.`);
            break;
          }
        }

        warehouseState = 'ON_HOLD';
        warehouseCancelOutcome = 'FAILED';
        endStep(
          'cancel_warehouse',
          'failed',
          `Warehouse cancel failed after retry; keeping hold on shipment ${computeHeldShipmentIds().join(', ')}.`,
        );
        break;
      }
    }

    await saveStep('cancel_warehouse', { outcome: warehouseCancelOutcome, warehouseState });
  }

  // ---------------------------------------------------------------- Final outcome selection
  if (!refundVerified) {
    return finish({
      outcome: 'HANDED_OVER',
      handoverReason: 'STATE_UNKNOWN',
      safeToRetry: false,
      holdKept: computeHeldShipmentIds().length > 0,
    });
  }

  if (refundState === 'FAILED') {
    return finish({
      outcome: 'HANDED_OVER',
      handoverReason: 'REFUND_FAILED',
      safeToRetry: false,
      holdKept: computeHeldShipmentIds().length > 0,
    });
  }

  if (warehouseCancelOutcome === 'PARTIAL') {
    if (refundState === 'SUCCESS' || refundState === 'PENDING') {
      return finish({
        outcome: 'HANDED_OVER',
        handoverReason: 'WAREHOUSE_PARTIAL_CANCEL',
        safeToRetry: false,
        holdKept: true,
      });
    }
    return finish({
      outcome: 'HANDED_OVER',
      handoverReason: 'STATE_UNKNOWN',
      safeToRetry: false,
      holdKept: true,
    });
  }

  if (warehouseCancelOutcome === 'FAILED') {
    if (refundState === 'SUCCESS' || refundState === 'PENDING') {
      return finish({
        outcome: 'HANDED_OVER',
        handoverReason: 'WAREHOUSE_CANCEL_FAILED',
        safeToRetry: false,
        holdKept: true,
      });
    }
    return finish({
      outcome: 'HANDED_OVER',
      handoverReason: 'STATE_UNKNOWN',
      safeToRetry: false,
      holdKept: true,
    });
  }

  if (refundState === 'SUCCESS') {
    return finish({
      outcome: 'CANCELLED_REFUNDED',
      handoverReason: null,
      safeToRetry: false,
      holdKept: false,
    });
  }

  if (refundState === 'PENDING') {
    return finish({
      outcome: 'CANCELLED_REFUND_PENDING',
      handoverReason: null,
      safeToRetry: false,
      holdKept: false,
    });
  }

  return finish({
    outcome: 'HANDED_OVER',
    handoverReason: 'STATE_UNKNOWN',
    safeToRetry: false,
    holdKept: computeHeldShipmentIds().length > 0,
  });
}
