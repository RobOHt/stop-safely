import type { CallTarget, FaultKind, FaultSpec, MerchantPolicy, Scenario } from '../core/types';
import { BASE_TICKET, cloneOrder, cloneRequest, cloneWarehouse } from './catalog';

export const APPLICABLE_FAULTS: Readonly<Record<CallTarget, readonly FaultKind[]>> = {
  'shopify.getOrder': ['error_before_effect', 'throttled', 'slow'],
  'shopify.orderCancel': [
    'error_before_effect',
    'error_after_effect',
    'throttled',
    'slow',
    'rejected',
    'job_failed',
    'job_slow',
    'refund_pending',
    'refund_failed',
  ],
  'shopify.getCancelJob': ['error_before_effect', 'throttled'],
  'shopify.refundCreate': [
    'error_before_effect',
    'error_after_effect',
    'throttled',
    'rejected',
    'refund_pending',
    'refund_failed',
  ],
  'warehouse.findOrder': ['error_before_effect', 'throttled', 'slow'],
  'warehouse.hold': ['error_before_effect', 'error_after_effect', 'throttled', 'rejected', 'race_packed'],
  'warehouse.release': ['error_before_effect', 'error_after_effect'],
  'warehouse.cancel': ['error_before_effect', 'error_after_effect', 'throttled', 'rejected', 'partial'],
  'gorgias.getTicket': ['error_before_effect'],
  'gorgias.addNote': ['error_before_effect', 'error_after_effect', 'throttled', 'rejected'],
  'gorgias.addTags': ['error_before_effect', 'throttled'],
};

export interface MatrixCase {
  target: CallTarget;
  fault: FaultKind;
  times: number;
  base: 'one-shipment' | 'two-shipments';
  scenario: Scenario;
}

function buildMatrixScenario(
  target: CallTarget,
  fault: FaultKind,
  times: number,
  base: 'one-shipment' | 'two-shipments',
): Scenario {
  const faults: FaultSpec[] = [];
  let policy: Partial<MerchantPolicy> | undefined;

  // Ensure conditional code paths (repair refund, hold release, note check) are actually exercised.
  if (target === 'shopify.refundCreate') {
    faults.push({ target: 'shopify.orderCancel', kind: 'refund_failed', times: 1 });
  } else if (target === 'warehouse.release') {
    faults.push({ target: 'shopify.orderCancel', kind: 'rejected', times: 1 });
    policy = { keepHoldWhenShopifyRefuses: false };
  } else if (target === 'gorgias.getTicket') {
    faults.push({ target: 'gorgias.addNote', kind: 'error_after_effect', times: 1 });
  }

  faults.push({ target, kind: fault, times });

  return {
    id: `matrix:${target}:${fault}:x${times}:${base}`,
    title: `${target} ${fault} x${times} (${base})`,
    summary: `Matrix case injecting ${fault} ${times} time(s) on ${target} using the ${base} base order.`,
    order: cloneOrder(),
    warehouse: cloneWarehouse(base),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults,
    policy,
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'basics',
  };
}

export function generateMatrixCases(): MatrixCase[] {
  const cases: MatrixCase[] = [];
  const targets = Object.keys(APPLICABLE_FAULTS) as CallTarget[];
  const timesList: readonly number[] = [1, 3];
  const bases: readonly ('one-shipment' | 'two-shipments')[] = ['one-shipment', 'two-shipments'];

  for (const target of targets) {
    const faults = APPLICABLE_FAULTS[target];
    for (const fault of faults) {
      for (const times of timesList) {
        for (const base of bases) {
          cases.push({
            target,
            fault,
            times,
            base,
            scenario: buildMatrixScenario(target, fault, times, base),
          });
        }
      }
    }
  }

  return cases;
}
