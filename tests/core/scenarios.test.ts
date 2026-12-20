import { describe, expect, it } from 'vitest';
import { simulate } from '../../src/core/simulate';
import { SCENARIOS, getScenarioById } from '../../src/scenarios/catalog';

describe('named scenarios catalog', () => {
  it('contains all 22 named scenarios', () => {
    expect(SCENARIOS).toHaveLength(22);
  });

  for (let i = 0; i < SCENARIOS.length; i++) {
    const scenario = SCENARIOS[i]!;
    it(`safe mode passes ${scenario.id} with expected outcome ${scenario.expect.outcome}`, async () => {
      const res = await simulate(scenario, { mode: 'safe', seed: i + 1 });
      const failed = res.invariants.filter((inv) => !inv.ok);

      expect(failed, `Failed invariants: ${failed.map((f) => `${f.id}: ${f.detail}`).join(' | ')}`).toEqual([]);
      expect(res.trace.final.outcome).toBe(scenario.expect.outcome);
      expect(res.trace.final.handover_reason).toBe(scenario.expect.handoverReason);
    });
  }

  it('is byte-for-byte deterministic for the same scenario and seed', async () => {
    const scenario = getScenarioById('refund-timeout-retried')!;
    const a = await simulate(scenario, { mode: 'safe', seed: 42 });
    const b = await simulate(scenario, { mode: 'safe', seed: 42 });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));

    const ba = await simulate(scenario, { mode: 'baseline', seed: 42 });
    const bb = await simulate(scenario, { mode: 'baseline', seed: 42 });
    expect(JSON.stringify(ba)).toBe(JSON.stringify(bb));
  });

  it('slow-cancel-job answers IN_PROGRESS first within budget and CANCELLED_REFUNDED on follow up', async () => {
    const scenario = getScenarioById('slow-cancel-job')!;
    const res = await simulate(scenario, { mode: 'safe', seed: 14 });
    expect(res.trace.responses.length).toBe(2);
    expect(res.trace.responses[0]!.response.outcome).toBe('IN_PROGRESS');
    expect(res.trace.responses[0]!.at - res.trace.startedAt).toBeLessThanOrEqual(8500);
    expect(res.trace.responses[1]!.via).toBe('follow_up');
    expect(res.trace.responses[1]!.response.outcome).toBe('CANCELLED_REFUNDED');
  });

  it('gorgias-down answers within budget and lands the note in the background', async () => {
    const scenario = getScenarioById('gorgias-down')!;
    const res = await simulate(scenario, { mode: 'safe', seed: 19 });
    expect(res.trace.responses[0]!.response.outcome).toBe('CANCELLED_REFUNDED');
    expect(res.trace.responses[0]!.at - res.trace.startedAt).toBeLessThanOrEqual(8500);
    expect(res.after.gorgias.internalNotes).toHaveLength(1);
    expect(res.trace.notes[0]!.written).toBe(true);
  });

  it('shopify-refuses keeps the warehouse hold and names the held shipment in the note', async () => {
    const scenario = getScenarioById('shopify-refuses')!;
    const res = await simulate(scenario, { mode: 'safe', seed: 6 });
    expect(res.after.warehouse?.shipments[0]?.onHold).toBe(true);
    expect(res.after.gorgias.internalNotes[0]).toContain('7001');
    expect(res.after.gorgias.internalNotes[0]).toContain('Do not release the hold on ShipBob shipment 7001');
  });

  it('warehouse-partial keeps shipment 7002 on hold and names it in the handover note', async () => {
    const scenario = getScenarioById('warehouse-partial')!;
    const res = await simulate(scenario, { mode: 'safe', seed: 12 });
    const s1 = res.after.warehouse?.shipments.find((s) => s.id === 7001);
    const s2 = res.after.warehouse?.shipments.find((s) => s.id === 7002);
    expect(s1?.status).toBe('Cancelled');
    expect(s2?.onHold).toBe(true);
    expect(res.after.gorgias.internalNotes[0]).toContain('7002');
  });

  it('asks-twice runs only one cancel and answers IN_PROGRESS to the duplicate', async () => {
    const scenario = getScenarioById('asks-twice')!;
    const res = await simulate(scenario, { mode: 'safe', seed: 15 });
    const dupResp = res.trace.responses.find((r) => r.via === 'duplicate');
    expect(dupResp?.response.outcome).toBe('IN_PROGRESS');
    expect(res.trace.final.outcome).toBe('CANCELLED_REFUNDED');
    expect(res.after.shopify.refunds).toHaveLength(1);
  });

  it('baseline mode exposes real failures on key fault scenarios', async () => {
    const cancelJobFails = await simulate(getScenarioById('cancel-job-fails')!, { mode: 'baseline', seed: 7 });
    expect(cancelJobFails.invariants.some((i) => i.id === 'truthful_reply' && !i.ok)).toBe(true);

    const refundFailed = await simulate(getScenarioById('refund-failed-repaired')!, { mode: 'baseline', seed: 9 });
    expect(refundFailed.invariants.some((i) => i.id === 'truthful_reply' && !i.ok)).toBe(true);

    const paypalPending = await simulate(getScenarioById('paypal-refund-pending')!, { mode: 'baseline', seed: 2 });
    expect(paypalPending.invariants.some((i) => i.id === 'truthful_reply' && !i.ok)).toBe(true);

    const asksTwice = await simulate(getScenarioById('asks-twice')!, { mode: 'baseline', seed: 15 });
    expect(asksTwice.invariants.some((i) => i.id === 'idempotent' && !i.ok)).toBe(true);
  });
});
