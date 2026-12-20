import { runBaselineCancel } from '../actions/baseline-cancel';
import type { VirtualClock } from '../sim/clock';
import { createWorld } from '../sim/world';
import { handleCancel } from './engine';
import { checkInvariants } from './invariants';
import { createMemoryJournal } from './journal';
import { createTraceRecorder } from './trace';
import {
  DEFAULT_POLICY,
  type EngineDeps,
  type IdSource,
  type MerchantPolicy,
  type RunMode,
  type Scenario,
  type SimResult,
  type Trace,
  type TraceEvent,
} from './types';

const SHOP_DOMAIN = 'northwind.myshopify.com';

function createDeterministicIds(seed: number): IdSource {
  let seq = 1;
  const seedTag = String(Math.abs(Math.trunc(seed))).padStart(4, '0');
  return {
    runId(): string {
      return `run_${seedTag}_${seq++}`;
    },
  };
}

function mergeEvents(lists: TraceEvent[][]): TraceEvent[] {
  const indexed: { ev: TraceEvent; order: number }[] = [];
  let order = 0;
  for (const list of lists) {
    for (const ev of list) {
      indexed.push({ ev, order: order++ });
    }
  }
  indexed.sort((a, b) => (a.ev.at !== b.ev.at ? a.ev.at - b.ev.at : a.order - b.order));
  return indexed.map((item) => item.ev);
}

export async function simulate(
  scenario: Scenario,
  opts: { mode: RunMode; seed?: number },
): Promise<SimResult> {
  const seed = opts.seed ?? 1;
  const mode = opts.mode;
  const world = createWorld({ scenario, seed });
  const before = world.snapshot();

  const policy: MerchantPolicy = {
    ...DEFAULT_POLICY,
    ...(scenario.policy ?? {}),
  };
  const ids = createDeterministicIds(seed);
  const journal = createMemoryJournal();
  const hasDuplicateCall = scenario.faults.some((f) => f.kind === 'duplicate_call');

  const makeDeps = (): EngineDeps => {
    const recorder = createTraceRecorder();
    const ports = world.ports((call) => recorder.call(call));
    return {
      ports,
      clock: world.clock,
      journal,
      policy,
      ids,
      recorder,
      shopDomain: SHOP_DOMAIN,
    };
  };

  let trace: Trace;

  if (mode === 'safe') {
    const deps1 = makeDeps();
    if (hasDuplicateCall) {
      const deps2 = makeDeps();
      const [r1, r2] = await Promise.all([
        handleCancel(scenario.request, deps1, 'initial'),
        handleCancel(scenario.request, deps2, 'duplicate'),
      ]);
      const t2 = await r2.settled;

      let tFollow: Trace | null = null;
      let t1: Trace;
      if (r1.response.outcome === 'IN_PROGRESS') {
        const waitSec = r1.response.check_again_after_seconds ?? 30;
        await world.clock.sleep(waitSec * 1000);
        t1 = await r1.settled;
        const depsFollow = makeDeps();
        const rFollow = await handleCancel(scenario.request, depsFollow, 'follow_up');
        tFollow = await rFollow.settled;
      } else {
        t1 = await r1.settled;
      }

      const responses = [...t1.responses, ...t2.responses, ...(tFollow ? tFollow.responses : [])];
      responses.sort((a, b) => a.at - b.at);

      trace = {
        runId: t1.runId,
        mode: 'safe',
        idempotencyKey: t1.idempotencyKey,
        request: scenario.request,
        startedAt: Math.min(t1.startedAt, t2.startedAt),
        endedAt: Math.max(t1.endedAt, t2.endedAt, tFollow?.endedAt ?? 0),
        events: mergeEvents([t1.events, t2.events, tFollow?.events ?? []]),
        calls: world.calls(),
        responses,
        final: tFollow ? tFollow.final : t1.final,
        notes: [...t1.notes, ...t2.notes],
        tagsAdded: [...t1.tagsAdded, ...t2.tagsAdded],
      };
    } else {
      const r1 = await handleCancel(scenario.request, deps1, 'initial');
      let t1: Trace;
      let tFollow: Trace | null = null;

      if (r1.response.outcome === 'IN_PROGRESS') {
        const waitSec = r1.response.check_again_after_seconds ?? 30;
        await world.clock.sleep(waitSec * 1000);
        t1 = await r1.settled;
        const depsFollow = makeDeps();
        const rFollow = await handleCancel(scenario.request, depsFollow, 'follow_up');
        tFollow = await rFollow.settled;
      } else {
        t1 = await r1.settled;
      }

      trace = {
        runId: t1.runId,
        mode: 'safe',
        idempotencyKey: t1.idempotencyKey,
        request: scenario.request,
        startedAt: t1.startedAt,
        endedAt: Math.max(t1.endedAt, tFollow?.endedAt ?? 0),
        events: mergeEvents([t1.events, tFollow?.events ?? []]),
        calls: world.calls(),
        responses: [...t1.responses, ...(tFollow ? tFollow.responses : [])],
        final: tFollow ? tFollow.final : t1.final,
        notes: t1.notes,
        tagsAdded: t1.tagsAdded,
      };
    }
  } else {
    // Baseline mode: plain two-step custom action.
    const deps1 = makeDeps();
    if (hasDuplicateCall) {
      const deps2 = makeDeps();
      const [r1, r2] = await Promise.all([
        runBaselineCancel(scenario.request, deps1, 'initial', scenario.order.name),
        runBaselineCancel(scenario.request, deps2, 'duplicate', scenario.order.name),
      ]);
      const [t1, t2] = await Promise.all([r1.settled, r2.settled]);

      // Drain scheduled Shopify async cancel jobs so `after` reflects real final system state.
      await (world.clock as VirtualClock).drain(60_000);

      const responses = [...t1.responses, ...t2.responses].sort((a, b) => a.at - b.at);
      trace = {
        runId: t1.runId,
        mode: 'baseline',
        idempotencyKey: t1.idempotencyKey,
        request: scenario.request,
        startedAt: Math.min(t1.startedAt, t2.startedAt),
        endedAt: Math.max(t1.endedAt, t2.endedAt),
        events: mergeEvents([t1.events, t2.events]),
        calls: world.calls(),
        responses,
        final: t1.final,
        notes: [...t1.notes, ...t2.notes],
        tagsAdded: [...t1.tagsAdded, ...t2.tagsAdded],
      };
    } else {
      const r1 = await runBaselineCancel(scenario.request, deps1, 'initial', scenario.order.name);
      const t1 = await r1.settled;

      // Drain scheduled Shopify async cancel jobs so `after` reflects real final system state.
      await (world.clock as VirtualClock).drain(60_000);

      trace = {
        ...t1,
        calls: world.calls(),
      };
    }
  }

  const after = world.snapshot();
  const invariants = checkInvariants({ scenario, before, after, trace });

  return {
    scenario,
    mode,
    seed,
    before,
    after,
    trace,
    invariants,
  };
}
