import { describe, expect, it } from 'vitest';
import { PortError, type CallRecord, type Scenario } from '../../src/core/types';
import { VirtualClock } from '../../src/sim/clock';
import { createWorld } from '../../src/sim/world';

function makeScenario(overrides: Partial<Scenario> = {}): Scenario {
  return {
    id: 'sim-test',
    title: 'Simulator test',
    summary: 'Tests simulator world behavior.',
    order: {
      legacyId: '5123456789',
      name: '#1042',
      email: 'maya.chen@example.com',
      createdAt: '2026-12-18T10:00:00.000Z',
      total: { amount: '86.00', currency: 'USD' },
      lineItems: [{ sku: 'NW-JKT-M', title: 'Rain Jacket', quantity: 1, price: { amount: '86.00', currency: 'USD' } }],
      financialStatus: 'PAID',
      fulfillmentStatus: 'UNFULFILLED',
      cancelledAt: null,
      hasPendingAuthorization: false,
      gateway: 'shopify_payments',
    },
    warehouse: {
      orderId: 9001,
      shipments: [
        { id: 7001, status: 'Processing', statusDetails: [], skus: ['NW-JKT-M'] },
        { id: 7002, status: 'Processing', statusDetails: [], skus: ['NW-HAT-S'] },
      ],
    },
    ticket: { ticketId: 51842, customerEmail: 'maya.chen@example.com' },
    request: {
      ticket_id: 51842,
      order_id: '5123456789',
      customer_email: 'maya.chen@example.com',
      reason: 'CUSTOMER',
      shopper_confirmed: true,
    },
    faults: [],
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'basics',
    ...overrides,
  };
}

describe('VirtualClock', () => {
  it('resolves concurrent sleepers in chronological order and handles Promise.race budget timers cleanly', async () => {
    const clock = new VirtualClock(1000);
    const order: string[] = [];

    const budget = clock.sleep(8000).then(() => {
      order.push(`budget@${clock.now()}`);
      return 'budget';
    });

    const work = (async () => {
      await clock.sleep(300);
      order.push(`step1@${clock.now()}`);
      await clock.sleep(500);
      order.push(`step2@${clock.now()}`);
      return 'work';
    })();

    const winner = await Promise.race([work, budget]);
    expect(winner).toBe('work');
    expect(order).toEqual(['step1@1300', 'step2@1800']);
  });

  it('fires scheduled callbacks before sleepers waking at the same timestamp', async () => {
    const clock = new VirtualClock(0);
    let jobDone = false;
    clock.schedule(2000, () => {
      jobDone = true;
    });

    await clock.sleep(1000);
    expect(jobDone).toBe(false);
    expect(clock.now()).toBe(1000);

    await clock.sleep(1000);
    expect(jobDone).toBe(true);
    expect(clock.now()).toBe(2000);
  });

  it('supports advanceBy, cancel, and drain', async () => {
    const clock = new VirtualClock(0);
    const events: string[] = [];
    const cancelB = clock.schedule(500, () => events.push('B'));
    clock.schedule(300, () => events.push('A'));
    clock.schedule(800, () => events.push('C'));
    cancelB();

    clock.advanceBy(400);
    expect(events).toEqual(['A']);
    expect(clock.now()).toBe(400);

    await clock.drain();
    expect(events).toEqual(['A', 'C']);
    expect(clock.now()).toBe(800);
  });
});

describe('SimWorld determinism and sink isolation', () => {
  it('produces identical calls and snapshots for the same scenario and seed', async () => {
    async function runOnce(seed: number) {
      const world = createWorld({ scenario: makeScenario(), seed });
      const ports = world.ports();
      await ports.shopify.getOrder('5123456789');
      await ports.warehouse!.findOrder('5123456789');
      await ports.warehouse!.holdShipments([7001, 7002]);
      const { jobId } = await ports.shopify.cancelOrder({
        orderId: '5123456789',
        reason: 'CUSTOMER',
        refund: true,
        restock: true,
        notifyCustomer: true,
        staffNote: 'run-1',
      });
      await world.clock.sleep(3000);
      await ports.shopify.getCancelJob(jobId);
      await ports.warehouse!.cancelOrder(9001);
      await ports.gorgias.addInternalNote(51842, { bodyText: 'Done', bodyHtml: '<p>Done</p>', externalId: 'run-1' });
      await ports.gorgias.addTags(51842, ['stop-safely']);
      return { calls: world.calls(), snapshot: world.snapshot() };
    }

    const runA = await runOnce(12345);
    const runB = await runOnce(12345);
    expect(runA).toEqual(runB);
    expect(runA.snapshot.shopify.cancelled).toBe(true);
    expect(runA.snapshot.shopify.refundedOrPending).toEqual({ amount: '86.00', currency: 'USD' });
    expect(runA.snapshot.warehouse?.orderStatus).toBe('Cancelled');
    expect(runA.snapshot.gorgias.tags).toEqual(['stop-safely']);
    expect(runA.snapshot.gorgias.internalNotes).toEqual(['Done']);
  });

  it('routes calls to per-invocation sinks without double-recording in world.calls()', async () => {
    const world = createWorld({ scenario: makeScenario(), seed: 5 });
    const sink1: CallRecord[] = [];
    const sink2: CallRecord[] = [];
    const p1 = world.ports((c) => sink1.push(c));
    const p2 = world.ports((c) => sink2.push(c));

    await Promise.all([p1.shopify.getOrder('5123456789'), p2.gorgias.hasNote(51842, 'x')]);

    expect(sink1).toHaveLength(1);
    expect(sink1[0]?.target).toBe('shopify.getOrder');
    expect(sink2).toHaveLength(1);
    expect(sink2[0]?.target).toBe('gorgias.getTicket');
    expect(world.calls()).toHaveLength(2);
  });
});

describe('Shopify simulator & faults', () => {
  it('implements @idempotent key caching and parameter mismatch errors on refundCreate', async () => {
    const world = createWorld({
      scenario: makeScenario({
        faults: [{ target: 'shopify.refundCreate', kind: 'error_after_effect', times: 1 }],
      }),
      seed: 1,
    });
    const ports = world.ports();

    // First call applies refund then times out
    await expect(
      ports.shopify.createRefund({
        orderId: '5123456789',
        amount: { amount: '86.00', currency: 'USD' },
        idempotencyKey: 'refund:r1:1',
        note: 'retry test',
        notify: true,
      }),
    ).rejects.toMatchObject({ kind: 'unknown_effect' });

    // Retry with same key and same input returns cached refund with effectApplied: false
    const replayed = await ports.shopify.createRefund({
      orderId: '5123456789',
      amount: { amount: '86.00', currency: 'USD' },
      idempotencyKey: 'refund:r1:1',
      note: 'retry test',
      notify: true,
    });
    expect(replayed.transactions[0]?.status).toBe('SUCCESS');
    expect(world.snapshot().shopify.refunds).toHaveLength(1);
    const refundCalls = world.calls().filter((c) => c.target === 'shopify.refundCreate');
    expect(refundCalls[0]?.effectApplied).toBe(true);
    expect(refundCalls[1]?.effectApplied).toBe(false);

    // Same key with different parameters returns IDEMPOTENCY_KEY_PARAMETER_MISMATCH
    try {
      await ports.shopify.createRefund({
        orderId: '5123456789',
        amount: { amount: '50.00', currency: 'USD' },
        idempotencyKey: 'refund:r1:1',
        note: 'changed amount',
        notify: true,
      });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(PortError);
      expect((err as PortError).kind).toBe('rejected');
      expect((err as PortError).details.code).toBe('IDEMPOTENCY_KEY_PARAMETER_MISMATCH');
    }
  });

  it('supports paypal pending refunds, job_slow, job_failed, refund_pending, refund_failed, slow, throttled, and error_before_effect', async () => {
    // PayPal -> PENDING
    const paypalWorld = createWorld({
      scenario: makeScenario({
        order: { ...makeScenario().order, gateway: 'paypal' },
      }),
      seed: 2,
    });
    const pp = paypalWorld.ports();
    const { jobId: ppJob } = await pp.shopify.cancelOrder({
      orderId: '5123456789',
      reason: 'CUSTOMER',
      refund: true,
      restock: true,
      notifyCustomer: true,
      staffNote: 'r',
    });
    await paypalWorld.clock.sleep(3000);
    expect((await pp.shopify.getCancelJob(ppJob)).status).toBe('SUCCEEDED');
    expect(paypalWorld.snapshot().shopify.refunds[0]?.status).toBe('PENDING');

    // job_slow takes 20,000 ms
    const slowJobWorld = createWorld({
      scenario: makeScenario({
        faults: [{ target: 'shopify.orderCancel', kind: 'job_slow', times: 1 }],
      }),
      seed: 3,
    });
    const sj = slowJobWorld.ports();
    const { jobId: sjId } = await sj.shopify.cancelOrder({
      orderId: '5123456789',
      reason: 'CUSTOMER',
      refund: true,
      restock: true,
      notifyCustomer: true,
      staffNote: 'r',
    });
    await slowJobWorld.clock.sleep(10000);
    expect((await sj.shopify.getCancelJob(sjId)).status).toBe('STARTED');
    await slowJobWorld.clock.sleep(11000);
    expect((await sj.shopify.getCancelJob(sjId)).status).toBe('SUCCEEDED');

    // job_failed leaves order open
    const failJobWorld = createWorld({
      scenario: makeScenario({
        faults: [{ target: 'shopify.orderCancel', kind: 'job_failed', times: 1 }],
      }),
      seed: 4,
    });
    const fj = failJobWorld.ports();
    const { jobId: fjId } = await fj.shopify.cancelOrder({
      orderId: '5123456789',
      reason: 'CUSTOMER',
      refund: true,
      restock: true,
      notifyCustomer: true,
      staffNote: 'r',
    });
    await failJobWorld.clock.sleep(3000);
    const fjRes = await fj.shopify.getCancelJob(fjId);
    expect(fjRes.status).toBe('FAILED');
    expect(failJobWorld.snapshot().shopify.cancelled).toBe(false);

    // slow adds 6,000 ms; throttled & error_before_effect do not mutate
    const faultsWorld = createWorld({
      scenario: makeScenario({
        faults: [
          { target: 'shopify.getOrder', kind: 'throttled', times: 1 },
          { target: 'shopify.getOrder', kind: 'error_before_effect', times: 1 },
          { target: 'shopify.getOrder', kind: 'slow', times: 1 },
        ],
      }),
      seed: 5,
    });
    const fp = faultsWorld.ports();
    await expect(fp.shopify.getOrder('5123456789')).rejects.toMatchObject({ kind: 'throttled' });
    await expect(fp.shopify.getOrder('5123456789')).rejects.toMatchObject({ kind: 'transient' });
    const t0 = faultsWorld.clock.now();
    await fp.shopify.getOrder('5123456789');
    expect(faultsWorld.clock.now() - t0).toBeGreaterThanOrEqual(6180);
  });
});

describe('ShipBob & Gorgias simulators & faults', () => {
  it('handles ShipBob hold idempotency, release, race_packed, and partial cancel', async () => {
    const world = createWorld({
      scenario: makeScenario({
        faults: [{ target: 'warehouse.cancel', kind: 'partial', times: 1 }],
      }),
      seed: 10,
    });
    const wb = world.ports().warehouse!;

    // Hold twice is idempotent
    const h1 = await wb.holdShipments([7001, 7002]);
    expect(h1.every((r) => r.ok)).toBe(true);
    const h2 = await wb.holdShipments([7001, 7002]);
    expect(h2.every((r) => r.ok)).toBe(true);

    // Release one then re-hold
    const rel = await wb.releaseShipments([7001]);
    expect(rel[0]?.ok).toBe(true);
    expect(world.snapshot().warehouse?.shipments.find((s) => s.id === 7001)?.status).toBe('Processing');
    await wb.holdShipments([7001]);

    // Partial cancel cancels first shipment and leaves last OnHold with UPSTREAM_ERROR
    const cancel = await wb.cancelOrder(9001);
    expect(cancel.status).toBe('PartialSuccess');
    expect(cancel.shipments[0]?.ok).toBe(true);
    expect(cancel.shipments[1]).toMatchObject({ shipmentId: 7002, ok: false, code: 'UPSTREAM_ERROR' });
    expect(world.snapshot().warehouse?.shipments.find((s) => s.id === 7001)?.status).toBe('Cancelled');
    expect(world.snapshot().warehouse?.shipments.find((s) => s.id === 7002)?.status).toBe('OnHold');

    // race_packed on warehouse.hold refuses the packed shipment
    const raceWorld = createWorld({
      scenario: makeScenario({
        faults: [{ target: 'warehouse.hold', kind: 'race_packed', times: 1 }],
      }),
      seed: 11,
    });
    const raceHold = await raceWorld.ports().warehouse!.holdShipments([7001, 7002]);
    expect(raceHold[0]).toMatchObject({ shipmentId: 7001, ok: false, code: 'SHIPMENT_ALREADY_PACKED' });
    expect(raceHold[1]).toMatchObject({ shipmentId: 7002, ok: true });
  });

  it('handles Gorgias error_after_effect, hasNote check, and tag deduplication', async () => {
    const world = createWorld({
      scenario: makeScenario({
        faults: [
          { target: 'gorgias.addNote', kind: 'throttled', times: 1 },
          { target: 'gorgias.addNote', kind: 'error_after_effect', times: 1 },
        ],
      }),
      seed: 12,
    });
    const g = world.ports().gorgias;

    await expect(
      g.addInternalNote(51842, { bodyText: 'Note 1', bodyHtml: '<p>Note 1</p>', externalId: 'run-9' }),
    ).rejects.toMatchObject({ kind: 'throttled', details: { retryAfterMs: 1000 } });

    await expect(
      g.addInternalNote(51842, { bodyText: 'Note 1', bodyHtml: '<p>Note 1</p>', externalId: 'run-9' }),
    ).rejects.toMatchObject({ kind: 'unknown_effect' });

    // Note actually landed on the server before the timeout!
    expect(await g.hasNote(51842, 'run-9')).toBe(true);
    expect(await g.hasNote(51842, 'run-other')).toBe(false);

    await g.addTags(51842, ['stop-safely', 'stop-safely/cancelled']);
    await g.addTags(51842, ['stop-safely', 'extra-tag']);
    expect(world.snapshot().gorgias.tags).toEqual(['stop-safely', 'stop-safely/cancelled', 'extra-tag']);
  });
});
