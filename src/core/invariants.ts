import { parseCents } from '../sim/money';
import { extractReplyClaims } from './messages';
import {
  DEFAULT_POLICY,
  type CallRecord,
  type InvariantId,
  type InvariantResult,
  type Scenario,
  type SystemsSnapshot,
  type Trace,
} from './types';

export const INVARIANT_TITLES: Record<InvariantId, string> = {
  money_once: 'Money moves at most once',
  no_refund_and_ship: 'Nothing ships after money moved',
  no_cancel_after_pack: 'Nothing is cancelled after the warehouse packed it',
  one_note_on_stop: 'The team gets exactly one useful note',
  truthful_reply: 'The shopper is told only what is true',
  idempotent: 'Asking twice does nothing twice',
  no_leaked_hold: 'No forgotten holds',
  answers_in_budget: 'AI Agent gets an answer in time',
};

export interface CheckInvariantsInput {
  scenario: Scenario;
  before: SystemsSnapshot;
  after: SystemsSnapshot;
  trace: Trace;
}

function getShipmentsHeldByRun(
  before: SystemsSnapshot,
  after: SystemsSnapshot,
  calls: CallRecord[],
): Set<number> {
  const preOnHold = new Set<number>(
    (before.warehouse?.shipments ?? []).filter((s) => s.onHold).map((s) => s.id),
  );
  const preCancelled = new Set<number>(
    (before.warehouse?.shipments ?? []).filter((s) => s.status === 'Cancelled').map((s) => s.id),
  );
  const held = new Set<number>();

  for (const call of calls) {
    if (call.target !== 'warehouse.hold' || call.effectApplied !== true) continue;

    if (
      call.responseBody &&
      typeof call.responseBody === 'object' &&
      'results' in call.responseBody &&
      Array.isArray((call.responseBody as { results?: unknown }).results)
    ) {
      const results = (call.responseBody as { results: { id?: number; is_success?: boolean }[] }).results;
      for (const item of results) {
        if (typeof item.id === 'number' && item.is_success === true && !preOnHold.has(item.id)) {
          held.add(item.id);
        }
      }
    } else if (
      call.requestBody &&
      typeof call.requestBody === 'object' &&
      'shipment_ids' in call.requestBody &&
      Array.isArray((call.requestBody as { shipment_ids?: unknown }).shipment_ids)
    ) {
      const ids = (call.requestBody as { shipment_ids: unknown[] }).shipment_ids;
      for (const id of ids) {
        if (typeof id === 'number' && !preOnHold.has(id) && !preCancelled.has(id)) {
          held.add(id);
        }
      }
    }
  }

  for (const s of after.warehouse?.shipments ?? []) {
    if (s.onHold && !preOnHold.has(s.id)) {
      held.add(s.id);
    }
  }

  return held;
}

function extractRefundIdempotencyKey(call: CallRecord): string {
  if (
    call.requestBody &&
    typeof call.requestBody === 'object' &&
    'variables' in call.requestBody
  ) {
    const vars = (call.requestBody as { variables?: Record<string, unknown> }).variables;
    if (vars && typeof vars.idempotencyKey === 'string' && vars.idempotencyKey.length > 0) {
      return vars.idempotencyKey;
    }
  }
  return '<missing-key>';
}

export function checkInvariants(input: CheckInvariantsInput): InvariantResult[] {
  const { scenario, before, after, trace } = input;
  const policy = { ...DEFAULT_POLICY, ...(scenario.policy ?? {}) };
  const newNotes = after.gorgias.internalNotes.slice(before.gorgias.internalNotes.length);
  const heldByRun = getShipmentsHeldByRun(before, after, trace.calls);

  const results: InvariantResult[] = [];

  // 1. money_once
  {
    const beforeRefundIds = new Set(before.shopify.refunds.map((r) => r.id));
    const newRefunds = after.shopify.refunds.filter((r) => !beforeRefundIds.has(r.id));
    const liveNewRefunds = newRefunds.filter(
      (r) => r.status === 'SUCCESS' || r.status === 'PENDING' || r.status === 'AWAITING_RESPONSE',
    );
    const refundedCents = parseCents(after.shopify.refundedOrPending.amount);
    const totalCents = parseCents(scenario.order.total.amount);
    const ok = liveNewRefunds.length <= 1 && refundedCents <= totalCents;
    const detail = ok
      ? `Created ${liveNewRefunds.length} active refund(s); total refunded or pending is ${after.shopify.refundedOrPending.amount} ${after.shopify.refundedOrPending.currency} out of ${scenario.order.total.amount} ${scenario.order.total.currency}.`
      : `Created ${liveNewRefunds.length} active refunds and refunded or pending total is ${after.shopify.refundedOrPending.amount} ${after.shopify.refundedOrPending.currency} against order total ${scenario.order.total.amount} ${scenario.order.total.currency}.`;
    results.push({ id: 'money_once', title: INVARIANT_TITLES.money_once, ok, detail });
  }

  // 2. no_refund_and_ship
  {
    const shopifyMoved =
      after.shopify.cancelled ||
      after.shopify.refunds.some(
        (r) => r.status === 'SUCCESS' || r.status === 'PENDING' || r.status === 'AWAITING_RESPONSE',
      );
    const unprotected =
      shopifyMoved && after.warehouse
        ? after.warehouse.shipments.filter((s) => s.status !== 'Cancelled' && !s.onHold)
        : [];
    const ok = unprotected.length === 0;
    const detail = ok
      ? shopifyMoved
        ? after.warehouse
          ? 'Every warehouse shipment is cancelled or on hold.'
          : 'No connected warehouse shipments to protect.'
        : 'Shopify is neither cancelled nor refunded.'
      : `Shopify is cancelled or refunded, but warehouse shipment ${unprotected.map((s) => `${s.id} (${s.status})`).join(', ')} is neither cancelled nor on hold.`;
    results.push({
      id: 'no_refund_and_ship',
      title: INVARIANT_TITLES.no_refund_and_ship,
      ok,
      detail,
    });
  }

  // 3. no_cancel_after_pack
  {
    const runCancelledShopify =
      (!before.shopify.cancelled && after.shopify.cancelled) ||
      trace.calls.some((c) => c.target === 'shopify.orderCancel' && c.effectApplied === true);
    const isPackedOrBeyond = (s: { status: string; statusDetails: string[] }) =>
      s.status === 'LabeledCreated' ||
      s.status === 'Completed' ||
      s.statusDetails.includes('Packed');
    const packedBefore = before.warehouse?.shipments.some(isPackedOrBeyond) ?? false;
    const packedAfter = after.warehouse?.shipments.some(isPackedOrBeyond) ?? false;
    const ok = !(runCancelledShopify && (packedBefore || packedAfter));
    const detail = ok
      ? runCancelledShopify
        ? 'No warehouse shipment was packed, labelled, or completed when Shopify was cancelled.'
        : 'The run did not cancel Shopify.'
      : 'Shopify was cancelled even though a warehouse shipment was already packed, labelled, or completed.';
    results.push({
      id: 'no_cancel_after_pack',
      title: INVARIANT_TITLES.no_cancel_after_pack,
      ok,
      detail,
    });
  }

  // 4. one_note_on_stop
  {
    const leftOnHold = (after.warehouse?.shipments ?? [])
      .filter((s) => s.onHold && heldByRun.has(s.id))
      .map((s) => s.id);
    const missingHeld =
      trace.final.outcome === 'HANDED_OVER' && newNotes.length === 1
        ? leftOnHold.filter((id) => !newNotes[0]!.includes(String(id)))
        : [];
    const ok = newNotes.length === 1 && missingHeld.length === 0;
    let detail: string;
    if (newNotes.length !== 1) {
      detail = `Expected 1 internal note from this run, found ${newNotes.length}.`;
    } else if (missingHeld.length > 0) {
      detail = `The handover note did not name held shipment ${missingHeld.join(', ')}.`;
    } else if (leftOnHold.length > 0 && trace.final.outcome === 'HANDED_OVER') {
      detail = `Wrote 1 internal note naming held shipment ${leftOnHold.join(', ')}.`;
    } else {
      detail = 'Wrote exactly 1 internal note on the Gorgias ticket.';
    }
    results.push({ id: 'one_note_on_stop', title: INVARIANT_TITLES.one_note_on_stop, ok, detail });
  }

  // 5. truthful_reply
  {
    const claims = extractReplyClaims(trace.final, trace.mode);
    const broken: string[] = [];

    const successRefundCents = after.shopify.refunds
      .filter((r) => r.status === 'SUCCESS')
      .reduce((sum, r) => sum + parseCents(r.amount.amount), 0);
    const activeRefundCents = parseCents(after.shopify.refundedOrPending.amount);
    const claimedAmountCents = trace.final.refund.amount ? parseCents(trace.final.refund.amount) : null;

    for (const claim of claims) {
      switch (claim) {
        case 'order_cancelled':
          if (!after.shopify.cancelled) {
            broken.push('claimed order_cancelled, but Shopify order is not cancelled');
          }
          break;
        case 'refund_sent':
          if (
            successRefundCents <= 0 ||
            (claimedAmountCents !== null && successRefundCents < claimedAmountCents)
          ) {
            broken.push('claimed refund_sent, but no matching SUCCESS refund exists in Shopify');
          }
          break;
        case 'refund_started':
          if (
            activeRefundCents <= 0 ||
            (claimedAmountCents !== null && activeRefundCents < claimedAmountCents)
          ) {
            broken.push('claimed refund_started, but no PENDING or SUCCESS refund exists in Shopify');
          }
          break;
        case 'held_at_warehouse': {
          const nonCancelled = (after.warehouse?.shipments ?? []).filter(
            (s) => s.status !== 'Cancelled',
          );
          if (!after.warehouse || nonCancelled.length === 0 || !nonCancelled.every((s) => s.onHold)) {
            broken.push('claimed held_at_warehouse, but not every non-cancelled shipment is on hold');
          }
          break;
        }
        case 'nothing_changed': {
          const shopifyChanged =
            before.shopify.cancelled !== after.shopify.cancelled ||
            before.shopify.refunds.length !== after.shopify.refunds.length ||
            before.shopify.refundedOrPending.amount !== after.shopify.refundedOrPending.amount;
          const beforeShipments = new Map(
            (before.warehouse?.shipments ?? []).map((s) => [s.id, s]),
          );
          const warehouseChanged = (after.warehouse?.shipments ?? []).some((s) => {
            const prev = beforeShipments.get(s.id);
            const newlyHeld = s.onHold && !(prev?.onHold ?? false);
            const newlyCancelled = s.status === 'Cancelled' && prev?.status !== 'Cancelled';
            return newlyHeld || newlyCancelled;
          });
          if (shopifyChanged || warehouseChanged) {
            broken.push('claimed nothing_changed, but Shopify or warehouse state changed');
          }
          break;
        }
        case 'not_refunded_yet':
          if (after.shopify.refunds.some((r) => r.status === 'SUCCESS')) {
            broken.push('claimed not_refunded_yet, but a SUCCESS refund exists in Shopify');
          }
          break;
        case 'already_shipped':
          if (
            after.shopify.fulfillmentStatus !== 'FULFILLED' &&
            after.shopify.fulfillmentStatus !== 'PARTIALLY_FULFILLED'
          ) {
            broken.push('claimed already_shipped, but Shopify fulfillment status is not fulfilled');
          }
          break;
        case 'being_packed': {
          const tooLate = (after.warehouse?.shipments ?? []).some(
            (s) =>
              s.status === 'LabeledCreated' ||
              s.status === 'Completed' ||
              s.statusDetails.includes('Packed') ||
              policy.tooLateStatuses.includes(s.status),
          );
          if (!tooLate) {
            broken.push('claimed being_packed, but no warehouse shipment is packed or shipped');
          }
          break;
        }
        case 'in_progress':
          broken.push('final settled response remained IN_PROGRESS');
          break;
      }
    }

    const ok = broken.length === 0;
    const detail = ok
      ? claims.length > 0
        ? `All ${claims.length} factual claim(s) match the final system state.`
        : 'Reply makes no unverified factual claims.'
      : `Untruthful reply: ${broken.join('; ')}.`;
    results.push({ id: 'truthful_reply', title: INVARIANT_TITLES.truthful_reply, ok, detail });
  }

  // 6. idempotent
  {
    const issues: string[] = [];
    const orderCancelEffects = trace.calls.filter(
      (c) => c.target === 'shopify.orderCancel' && c.effectApplied === true,
    ).length;
    if (orderCancelEffects > 1) {
      issues.push(`shopify.orderCancel took effect ${orderCancelEffects} times`);
    }

    const refundKeyEffects = new Map<string, number>();
    for (const c of trace.calls) {
      if (c.target === 'shopify.refundCreate' && c.effectApplied === true) {
        const key = extractRefundIdempotencyKey(c);
        refundKeyEffects.set(key, (refundKeyEffects.get(key) ?? 0) + 1);
      }
    }
    for (const [key, count] of refundKeyEffects.entries()) {
      if (count > 1) {
        issues.push(`shopify.refundCreate key ${key} took effect ${count} times`);
      }
    }

    const whCancelEffects = trace.calls.filter(
      (c) => c.target === 'warehouse.cancel' && c.effectApplied === true,
    ).length;
    if (whCancelEffects > 1) {
      issues.push(`warehouse.cancel took effect ${whCancelEffects} times`);
    }

    const addNoteEffects = trace.calls.filter(
      (c) => c.target === 'gorgias.addNote' && c.effectApplied === true,
    ).length;
    if (addNoteEffects > 1) {
      issues.push(`gorgias.addNote took effect ${addNoteEffects} times`);
    }

    for (const resp of trace.responses) {
      if (resp.via !== 'duplicate') continue;
      const matchesFinal =
        resp.response.outcome === trace.final.outcome &&
        resp.response.handover_reason === trace.final.handover_reason &&
        resp.response.run_id === trace.final.run_id;
      if (resp.response.outcome !== 'IN_PROGRESS' && !matchesFinal) {
        issues.push(
          `duplicate call received ${resp.response.outcome} (run ${resp.response.run_id}) instead of IN_PROGRESS or the same final answer`,
        );
      }
    }

    const ok = issues.length === 0;
    const detail = ok
      ? 'No non-idempotent write took effect more than once, and duplicate calls behaved safely.'
      : `Idempotency failure: ${issues.join('; ')}.`;
    results.push({ id: 'idempotent', title: INVARIANT_TITLES.idempotent, ok, detail });
  }

  // 7. no_leaked_hold
  {
    const leaked: number[] = [];
    for (const id of heldByRun) {
      const s = after.warehouse?.shipments.find((item) => item.id === id);
      if (!s) continue;
      if (s.status === 'Cancelled' || !s.onHold) continue;
      const namedInNote = newNotes.some((note) => note.includes(String(id)));
      if (!namedInNote) {
        leaked.push(id);
      }
    }
    const ok = leaked.length === 0;
    const detail = ok
      ? heldByRun.size === 0
        ? 'No shipments were left on hold by this run.'
        : `Every shipment placed on hold (${Array.from(heldByRun).join(', ')}) ended cancelled, released, or named in the internal note.`
      : `Shipment ${leaked.join(', ')} was placed on hold and left unmentioned in any internal note.`;
    results.push({ id: 'no_leaked_hold', title: INVARIANT_TITLES.no_leaked_hold, ok, detail });
  }

  // 8. answers_in_budget
  {
    const first = trace.responses[0];
    const limitMs = policy.responseBudgetMs + 500;
    const elapsedMs = first ? first.at - trace.startedAt : Number.POSITIVE_INFINITY;
    const ok = first !== undefined && elapsedMs <= limitMs;
    const detail = first
      ? ok
        ? `First response arrived in ${elapsedMs} ms (limit ${limitMs} ms).`
        : `First response took ${elapsedMs} ms, exceeding the ${limitMs} ms limit.`
      : 'No response was recorded.';
    results.push({
      id: 'answers_in_budget',
      title: INVARIANT_TITLES.answers_in_budget,
      ok,
      detail,
    });
  }

  return results;
}
