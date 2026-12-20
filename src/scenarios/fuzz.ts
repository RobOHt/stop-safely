import type { CallTarget, FaultKind, FaultSpec, MerchantPolicy, Scenario } from '../core/types';
import { createPrng } from '../sim/prng';
import { BASE_TICKET, cloneOrder, cloneRequest, cloneWarehouse } from './catalog';
import { APPLICABLE_FAULTS } from './matrix';

interface CandidateFault {
  target: CallTarget | null;
  kind: FaultKind;
}

const CANDIDATE_FAULTS: readonly CandidateFault[] = (() => {
  const list: CandidateFault[] = [];
  const targets = Object.keys(APPLICABLE_FAULTS) as CallTarget[];
  for (const target of targets) {
    for (const kind of APPLICABLE_FAULTS[target]) {
      list.push({ target, kind });
    }
  }
  list.push({ target: null, kind: 'duplicate_call' });
  return list;
})();

/**
 * Generates a deterministic fuzz scenario from a numeric seed:
 * 1 to 4 random faults (each with times 1 to 3), on a 1 or 2 shipment order
 * (occasionally with PayPal gateway or release-on-refuse policy).
 */
export function generateFuzzScenario(seed: number): Scenario {
  const prng = createPrng(seed * 2654435761 + 1013904223);
  const faultCount = prng.nextInt(1, 4);
  const faults: FaultSpec[] = [];
  let hasDuplicateCall = false;

  for (let i = 0; i < faultCount; i++) {
    const idx = prng.nextInt(0, CANDIDATE_FAULTS.length - 1);
    const chosen = CANDIDATE_FAULTS[idx]!;
    if (chosen.kind === 'duplicate_call') {
      if (hasDuplicateCall) continue;
      hasDuplicateCall = true;
      faults.push({ target: null, kind: 'duplicate_call', times: 1 });
    } else {
      const times = prng.nextInt(1, 3);
      faults.push({ target: chosen.target, kind: chosen.kind, times });
    }
  }

  if (faults.length === 0) {
    faults.push({ target: 'shopify.orderCancel', kind: 'error_before_effect', times: 1 });
  }

  const base: 'one-shipment' | 'two-shipments' = prng.nextInt(0, 1) === 0 ? 'one-shipment' : 'two-shipments';
  const gateway: 'shopify_payments' | 'paypal' = prng.nextInt(0, 4) === 0 ? 'paypal' : 'shopify_payments';
  const policy: Partial<MerchantPolicy> | undefined =
    prng.nextInt(0, 4) === 0 ? { keepHoldWhenShopifyRefuses: false } : undefined;

  return {
    id: `fuzz:${seed}`,
    title: `Fuzz seed ${seed}`,
    summary: `Deterministic fuzz plan for seed ${seed} with ${faults.length} fault(s).`,
    order: cloneOrder({ gateway }),
    warehouse: cloneWarehouse(base),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults,
    policy,
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'basics',
  };
}

export function generateFuzzScenarios(seedFrom: number, seedTo: number): Scenario[] {
  const out: Scenario[] = [];
  for (let seed = seedFrom; seed <= seedTo; seed++) {
    out.push(generateFuzzScenario(seed));
  }
  return out;
}
