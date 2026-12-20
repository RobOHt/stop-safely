import type {
  FaultKind,
  HandoverReason,
  Money,
  OutcomeCode,
  Scenario,
} from '../../src/core/types';

export function formatElapsed(ms: number): string {
  const clamped = Math.max(0, ms);
  return `+${(clamped / 1000).toFixed(2)}s`;
}

export function formatMoney(m: Money | null): string {
  if (!m) return 'None';
  return `${m.amount} ${m.currency}`;
}

export function formatOutcome(outcome: OutcomeCode): string {
  switch (outcome) {
    case 'CANCELLED_REFUNDED':
      return 'Cancelled and refunded';
    case 'CANCELLED_REFUND_PENDING':
      return 'Cancelled, refund pending';
    case 'ALREADY_CANCELLED':
      return 'Already cancelled';
    case 'NOT_CANCELLABLE_SHIPPED':
      return 'Already shipped';
    case 'NOT_CANCELLABLE_AT_WAREHOUSE':
      return 'Packed at warehouse';
    case 'IN_PROGRESS':
      return 'In progress';
    case 'HANDED_OVER':
      return 'Handed over';
  }
}

export function formatHandoverReason(reason: HandoverReason | null): string | null {
  if (!reason) return null;
  switch (reason) {
    case 'NOT_CONFIRMED':
      return 'Not confirmed';
    case 'IDENTITY_MISMATCH':
      return 'Identity mismatch';
    case 'REFUND_CAP':
      return 'Above refund cap';
    case 'SHOPIFY_CANCEL_FAILED':
      return 'Shopify cancel failed';
    case 'REFUND_FAILED':
      return 'Refund failed';
    case 'WAREHOUSE_CANCEL_FAILED':
      return 'Warehouse cancel failed';
    case 'WAREHOUSE_PARTIAL_CANCEL':
      return 'Warehouse partial cancel';
    case 'WAREHOUSE_EXCEPTION':
      return 'Warehouse exception';
    case 'DEPENDENCY_DOWN':
      return 'Service unavailable';
    case 'STATE_UNKNOWN':
      return 'State unknown';
  }
}

export type BadgeTone = 'pass' | 'warn' | 'fail' | 'neutral' | 'accent';

export function outcomeTone(outcome: OutcomeCode): BadgeTone {
  switch (outcome) {
    case 'CANCELLED_REFUNDED':
    case 'ALREADY_CANCELLED':
      return 'pass';
    case 'CANCELLED_REFUND_PENDING':
    case 'IN_PROGRESS':
    case 'NOT_CANCELLABLE_SHIPPED':
    case 'NOT_CANCELLABLE_AT_WAREHOUSE':
      return 'warn';
    case 'HANDED_OVER':
      return 'fail';
  }
}

export const GROUP_ORDER: readonly Scenario['group'][] = [
  'basics',
  'warehouse',
  'shopify',
  'refund',
  'gorgias',
  'concurrency',
  'policy',
];

export function groupLabel(group: Scenario['group']): string {
  switch (group) {
    case 'basics':
      return 'Basics';
    case 'warehouse':
      return 'Warehouse';
    case 'shopify':
      return 'Shopify';
    case 'refund':
      return 'Refund';
    case 'gorgias':
      return 'Gorgias';
    case 'concurrency':
      return 'Concurrency';
    case 'policy':
      return 'Policy';
  }
}

export function formatFaultLabel(kind: FaultKind): string {
  switch (kind) {
    case 'error_before_effect':
      return '503 before effect';
    case 'error_after_effect':
      return 'Timeout after commit';
    case 'throttled':
      return 'Rate limited (429 / THROTTLED)';
    case 'slow':
      return 'Slow response (+6s)';
    case 'rejected':
      return 'Business rejection';
    case 'partial':
      return 'Partial warehouse cancel';
    case 'job_failed':
      return 'Cancel job fails';
    case 'job_slow':
      return 'Cancel job slow (20s)';
    case 'refund_pending':
      return 'Refund stays pending';
    case 'refund_failed':
      return 'Refund fails';
    case 'race_packed':
      return 'Packed mid request';
    case 'duplicate_call':
      return 'Duplicate concurrent call';
  }
}

export function safeJsonStringify(value: unknown): string {
  if (value === undefined) return 'No body';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
