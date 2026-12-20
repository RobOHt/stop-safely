import { describe, expect, it } from 'vitest';
import { buildIdempotencyKey, handleCancel, normalizeLegacyOrderId } from '../../src/core/engine';
import { checkInvariants } from '../../src/core/invariants';
import { createMemoryJournal } from '../../src/core/journal';
import { buildOutcomeMessage } from '../../src/core/messages';
import { renderInternalNote } from '../../src/core/note';
import { simulate } from '../../src/core/simulate';
import { createTraceRecorder } from '../../src/core/trace';
import {
  DEFAULT_POLICY,
  type ActionResponse,
  type HandoverReason,
  type OutcomeCode,
  type SystemsSnapshot,
  type Trace,
} from '../../src/core/types';
import { BASE_TICKET, cloneOrder, cloneRequest, cloneWarehouse, getScenarioById } from '../../src/scenarios/catalog';
import { createWorld } from '../../src/sim/world';

const FORBIDDEN_COPY = /[\u2014\u2013!]| - /;

function assertCleanCopy(text: string): void {
  expect(text).not.toMatch(FORBIDDEN_COPY);
}

describe('core unit tests', () => {
  it('normalizes numeric and GID order IDs into the same idempotency key', () => {
    expect(normalizeLegacyOrderId('5123456789')).toBe('5123456789');
    expect(normalizeLegacyOrderId('gid://shopify/Order/5123456789')).toBe('5123456789');
    expect(buildIdempotencyKey('Northwind.myshopify.com', '5123456789')).toBe(
      buildIdempotencyKey('northwind.myshopify.com', 'gid://shopify/Order/5123456789'),
    );
  });

  it('serializes concurrent withLock calls for the same key and releases on error', async () => {
    const journal = createMemoryJournal();
    const log: string[] = [];

    const p1 = journal.withLock('k1', async () => {
      log.push('p1:start');
      await Promise.resolve();
      log.push('p1:end');
      return 1;
    });

    const p2 = journal.withLock('k1', async () => {
      log.push('p2:start');
      throw new Error('boom');
    });

    const p3 = journal.withLock('k1', async () => {
      log.push('p3:start');
      return 3;
    });

    expect(await p1).toBe(1);
    await expect(p2).rejects.toThrow('boom');
    expect(await p3).toBe(3);
    expect(log).toEqual(['p1:start', 'p1:end', 'p2:start', 'p3:start']);
  });

  it('produces clean copy with no forbidden dashes or exclamation marks across all outcomes and reasons', () => {
    const simpleOutcomes: OutcomeCode[] = [
      'CANCELLED_REFUNDED',
      'CANCELLED_REFUND_PENDING',
      'ALREADY_CANCELLED',
      'NOT_CANCELLABLE_SHIPPED',
      'NOT_CANCELLABLE_AT_WAREHOUSE',
      'IN_PROGRESS',
    ];
    for (const outcome of simpleOutcomes) {
      const built = buildOutcomeMessage({
        outcome,
        handoverReason: null,
        orderName: '#1042',
        refundState: outcome === 'CANCELLED_REFUND_PENDING' ? 'PENDING' : 'SUCCESS',
        refundAmount: { amount: '86.00', currency: 'USD' },
        holdKept: false,
        policy: DEFAULT_POLICY,
      });
      assertCleanCopy(built.sayToShopper);
    }

    const reasons: HandoverReason[] = [
      'NOT_CONFIRMED',
      'IDENTITY_MISMATCH',
      'REFUND_CAP',
      'SHOPIFY_CANCEL_FAILED',
      'REFUND_FAILED',
      'WAREHOUSE_CANCEL_FAILED',
      'WAREHOUSE_PARTIAL_CANCEL',
      'WAREHOUSE_EXCEPTION',
      'DEPENDENCY_DOWN',
      'STATE_UNKNOWN',
    ];
    for (const reason of reasons) {
      for (const holdKept of [false, true]) {
        const built = buildOutcomeMessage({
          outcome: 'HANDED_OVER',
          handoverReason: reason,
          orderName: '#1042',
          refundState: reason === 'WAREHOUSE_CANCEL_FAILED' ? 'SUCCESS' : 'NONE',
          refundAmount: { amount: '86.00', currency: 'USD' },
          holdKept,
          policy: DEFAULT_POLICY,
        });
        assertCleanCopy(built.sayToShopper);
        expect(built.tags).toContain('stop-safely/handover');
      }
    }
  });

  it('renders a 5-section handover note in exact order and names held shipments', () => {
    const response: ActionResponse = {
      outcome: 'HANDED_OVER',
      handover_reason: 'WAREHOUSE_PARTIAL_CANCEL',
      say_to_shopper:
        "Your order #1042 is cancelled, and your refund of 86.00 USD has been sent. One package was already in progress at our warehouse, and our team will make sure it doesn't ship and confirm by email.",
      order_name: '#1042',
      shopify: { status: 'CANCELLED' },
      refund: { status: 'SUCCESS', amount: '86.00', currency: 'USD' },
      warehouse: { status: 'PARTIALLY_CANCELLED' },
      safe_to_retry: false,
      check_again_after_seconds: null,
      run_id: 'run_0001_1',
    };

    const note = renderInternalNote({
      runId: 'run_0001_1',
      nowMs: Date.UTC(2026, 11, 18, 12, 0, 5),
      orderName: '#1042',
      response,
      policy: DEFAULT_POLICY,
      shopifyOrder: null,
      shopifyJobStatus: 'SUCCEEDED',
      shopifyError: null,
      warehouseOrder: {
        provider: 'shipbob',
        id: 9001,
        referenceId: '5123456789',
        status: 'Processing',
        shipments: [
          { id: 7001, status: 'Cancelled', statusDetails: [], trackingNumber: null },
          { id: 7002, status: 'OnHold', statusDetails: [], trackingNumber: null },
        ],
      },
      warehouseConnected: true,
      heldShipmentIds: [7002],
      releasedShipmentIds: [],
      expectedRefundAmount: { amount: '86.00', currency: 'USD' },
      events: [
        { type: 'step_end', at: Date.UTC(2026, 11, 18, 12, 0, 2), step: 'hold', result: 'ok', detail: 'Held 7001, 7002.' },
      ],
    });

    assertCleanCopy(note.bodyText);
    assertCleanCopy(note.bodyHtml);

    const idxHeadline = note.bodyText.indexOf('Stop Safely handed this over:');
    const idxWhere = note.bodyText.indexOf('Where things stand now');
    const idxNext = note.bodyText.indexOf('What to do next');
    const idxDoNot = note.bodyText.indexOf('Do not');
    const idxDid = note.bodyText.indexOf('What the action did');

    expect(idxHeadline).toBe(0);
    expect(idxWhere).toBeGreaterThan(idxHeadline);
    expect(idxNext).toBeGreaterThan(idxWhere);
    expect(idxDoNot).toBeGreaterThan(idxNext);
    expect(idxDid).toBeGreaterThan(idxDoNot);

    expect(note.bodyText).toContain('Order #1042, run run_0001_1');
    expect(note.bodyText).toContain('Do not release the hold on ShipBob shipment 7002.');
    expect(note.bodyText).toContain('Do not run the AI action again for this order.');
    expect(note.bodyHtml).toContain('<h3>Where things stand now</h3>');
    expect(note.bodyHtml).toContain('7002');
  });

  it('handles NOT_CONFIRMED with safe_to_retry=true and succeeds when retried after confirmation', async () => {
    const scenario = {
      id: 'not-confirmed-test',
      title: 'Not confirmed yet',
      summary: 'Shopper has not confirmed yet.',
      order: cloneOrder(),
      warehouse: cloneWarehouse('one-shipment'),
      ticket: { ...BASE_TICKET },
      request: cloneRequest({ shopper_confirmed: false }),
      faults: [],
      expect: { outcome: 'HANDED_OVER' as const, handoverReason: 'NOT_CONFIRMED' as const },
      group: 'policy' as const,
    };

    const firstSim = await simulate(scenario, { mode: 'safe', seed: 7 });
    expect(firstSim.trace.final.outcome).toBe('HANDED_OVER');
    expect(firstSim.trace.final.handover_reason).toBe('NOT_CONFIRMED');
    expect(firstSim.trace.final.safe_to_retry).toBe(true);
    expect(firstSim.invariants.every((i) => i.ok)).toBe(true);

    // Now test retrying with the same journal once shopper confirms.
    const world = createWorld({ scenario, seed: 8 });
    const journal = createMemoryJournal();
    let seq = 1;
    const ids = { runId: () => `run_retry_${seq++}` };

    const rec1 = createTraceRecorder();
    const r1 = await handleCancel(
      cloneRequest({ shopper_confirmed: false }),
      {
        ports: world.ports((c) => rec1.call(c)),
        clock: world.clock,
        journal,
        policy: DEFAULT_POLICY,
        ids,
        recorder: rec1,
        shopDomain: 'northwind.myshopify.com',
      },
      'initial',
    );
    await r1.settled;
    expect(r1.response.outcome).toBe('HANDED_OVER');
    expect(r1.response.safe_to_retry).toBe(true);

    const rec2 = createTraceRecorder();
    const r2 = await handleCancel(
      cloneRequest({ shopper_confirmed: true }),
      {
        ports: world.ports((c) => rec2.call(c)),
        clock: world.clock,
        journal,
        policy: DEFAULT_POLICY,
        ids,
        recorder: rec2,
        shopDomain: 'northwind.myshopify.com',
      },
      'initial',
    );
    await r2.settled;
    expect(r2.response.outcome).toBe('CANCELLED_REFUNDED');
  });

  it('handles ALREADY_CANCELLED orders and matches existing refund status', async () => {
    const scenario = {
      id: 'already-cancelled-test',
      title: 'Already cancelled',
      summary: 'Order was already cancelled and refunded.',
      order: cloneOrder({
        cancelledAt: '2026-12-18T11:00:00.000Z',
        financialStatus: 'REFUNDED',
      }),
      warehouse: {
        orderId: 9001,
        shipments: [{ id: 7001, status: 'Cancelled' as const, statusDetails: [], skus: ['NW-JKT-M'] }],
      },
      ticket: { ...BASE_TICKET },
      request: cloneRequest(),
      faults: [],
      expect: { outcome: 'ALREADY_CANCELLED' as const, handoverReason: null },
      group: 'basics' as const,
    };

    const res = await simulate(scenario, { mode: 'safe', seed: 11 });
    expect(res.trace.final.outcome).toBe('ALREADY_CANCELLED');
    expect(res.trace.final.say_to_shopper).toContain('was already cancelled');
    expect(res.trace.final.say_to_shopper).toContain('86.00 USD has been sent');
    expect(res.invariants.every((i) => i.ok)).toBe(true);
  });

  it('detects intentional violations across all 8 invariants', () => {
    const scenario = getScenarioById('clean-cancel')!;

    const before: SystemsSnapshot = {
      shopify: {
        cancelled: false,
        financialStatus: 'PAID',
        fulfillmentStatus: 'UNFULFILLED',
        refunds: [],
        refundedOrPending: { amount: '0.00', currency: 'USD' },
      },
      warehouse: {
        orderStatus: 'Processing',
        shipments: [{ id: 7001, status: 'Processing', onHold: false, statusDetails: ['Packed'] }],
      },
      gorgias: { tags: [], internalNotes: [] },
    };

    const after: SystemsSnapshot = {
      shopify: {
        cancelled: true,
        financialStatus: 'REFUNDED',
        fulfillmentStatus: 'UNFULFILLED',
        refunds: [
          { id: 'r1', amount: { amount: '86.00', currency: 'USD' }, status: 'SUCCESS' },
          { id: 'r2', amount: { amount: '86.00', currency: 'USD' }, status: 'SUCCESS' },
        ],
        refundedOrPending: { amount: '172.00', currency: 'USD' },
      },
      warehouse: {
        orderStatus: 'Processing',
        shipments: [
          { id: 7001, status: 'Processing', onHold: false, statusDetails: ['Packed'] },
          { id: 7002, status: 'OnHold', onHold: true, statusDetails: [] },
        ],
      },
      gorgias: { tags: [], internalNotes: [] },
    };

    const finalResponse: ActionResponse = {
      outcome: 'HANDED_OVER',
      handover_reason: 'DEPENDENCY_DOWN',
      say_to_shopper: 'Nothing has been changed on your order yet.',
      order_name: '#1042',
      shopify: { status: 'OPEN' },
      refund: { status: 'NONE', amount: null, currency: null },
      warehouse: { status: 'OPEN' },
      safe_to_retry: true,
      check_again_after_seconds: null,
      run_id: 'run_bad',
    };

    const trace: Trace = {
      runId: 'run_bad',
      mode: 'safe',
      idempotencyKey: 'cancel:northwind.myshopify.com:5123456789',
      request: scenario.request,
      startedAt: 0,
      endedAt: 15000,
      events: [],
      calls: [
        {
          id: 1,
          system: 'warehouse',
          target: 'warehouse.hold',
          method: 'POST',
          url: 'https://api.shipbob.com/2026-07/shipment:bulkPlaceOnHold',
          operationName: null,
          requestBody: { shipment_ids: [7002] },
          status: 200,
          responseBody: { results: [{ id: 7002, is_success: true }] },
          startedAt: 100,
          endedAt: 200,
          fault: null,
          effectApplied: true,
        },
        {
          id: 2,
          system: 'shopify',
          target: 'shopify.orderCancel',
          method: 'POST',
          url: 'https://northwind.myshopify.com/admin/api/2026-10/graphql.json',
          operationName: 'OrderCancel',
          requestBody: {},
          status: 200,
          responseBody: {},
          startedAt: 300,
          endedAt: 400,
          fault: null,
          effectApplied: true,
        },
        {
          id: 3,
          system: 'shopify',
          target: 'shopify.orderCancel',
          method: 'POST',
          url: 'https://northwind.myshopify.com/admin/api/2026-10/graphql.json',
          operationName: 'OrderCancel',
          requestBody: {},
          status: 200,
          responseBody: {},
          startedAt: 500,
          endedAt: 600,
          fault: null,
          effectApplied: true,
        },
      ],
      responses: [{ at: 12000, via: 'initial', response: finalResponse }],
      final: finalResponse,
      notes: [],
      tagsAdded: [],
    };

    const results = checkInvariants({ scenario, before, after, trace });
    const failedIds = results.filter((r) => !r.ok).map((r) => r.id);

    expect(failedIds).toContain('money_once');
    expect(failedIds).toContain('no_refund_and_ship');
    expect(failedIds).toContain('no_cancel_after_pack');
    expect(failedIds).toContain('one_note_on_stop');
    expect(failedIds).toContain('truthful_reply');
    expect(failedIds).toContain('idempotent');
    expect(failedIds).toContain('no_leaked_hold');
    expect(failedIds).toContain('answers_in_budget');
  });
});
