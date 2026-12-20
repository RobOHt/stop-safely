import type { CallTarget, FaultKind, FaultSpec } from '../core/types';

interface ActiveFault {
  target: CallTarget;
  kind: FaultKind;
  remaining: number;
}

export interface FaultController {
  /** Consume and return the next fault scheduled for `target`, or null if none remain. */
  nextFault(target: CallTarget): FaultKind | null;
}

export function createFaultController(specs: FaultSpec[]): FaultController {
  const active: ActiveFault[] = [];
  for (const spec of specs) {
    if (spec.target === null || spec.kind === 'duplicate_call') {
      continue;
    }
    const times = spec.times ?? 1;
    if (times > 0) {
      active.push({
        target: spec.target,
        kind: spec.kind,
        remaining: times,
      });
    }
  }

  return {
    nextFault(target: CallTarget): FaultKind | null {
      for (const entry of active) {
        if (entry.target === target && entry.remaining > 0) {
          entry.remaining -= 1;
          return entry.kind;
        }
      }
      return null;
    },
  };
}
