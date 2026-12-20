import { describe, expect, it } from 'vitest';
import { simulate } from '../../src/core/simulate';
import { generateMatrixCases } from '../../src/scenarios/matrix';

describe('fault matrix (safe mode)', () => {
  const cases = generateMatrixCases();

  it('covers all applicable (target, fault) x times(1, 3) x base(1, 2) combinations', () => {
    expect(cases.length).toBe(168);
  });

  it('has zero invariant failures across the entire fault matrix in safe mode', async () => {
    const failures: string[] = [];

    for (let i = 0; i < cases.length; i++) {
      const mc = cases[i]!;
      const res = await simulate(mc.scenario, { mode: 'safe', seed: 1000 + i });
      const failed = res.invariants.filter((inv) => !inv.ok);
      if (failed.length > 0) {
        failures.push(
          `${mc.scenario.id} -> ${failed.map((f) => `${f.id} (${f.detail})`).join('; ')}`,
        );
      }
    }

    expect(failures, failures.join('\n')).toEqual([]);
  });
});
