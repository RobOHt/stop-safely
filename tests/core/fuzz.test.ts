import { describe, expect, it } from 'vitest';
import { simulate } from '../../src/core/simulate';
import { generateFuzzScenario } from '../../src/scenarios/fuzz';

const SEED_FROM = 1;
const SEED_TO = 5000;

describe('seeded fuzz suite (safe mode)', () => {
  it(`passes all 5,000 seeded fuzz runs (${SEED_FROM}..${SEED_TO}) with zero invariant failures`, async () => {
    const failures: string[] = [];
    const batchSize = 50;

    for (let s = SEED_FROM; s <= SEED_TO; s += batchSize) {
      const end = Math.min(SEED_TO, s + batchSize - 1);
      const batch: Promise<void>[] = [];
      for (let seed = s; seed <= end; seed++) {
        batch.push(
          (async () => {
            const scenario = generateFuzzScenario(seed);
            const res = await simulate(scenario, { mode: 'safe', seed });
            const failed = res.invariants.filter((inv) => !inv.ok);
            if (failed.length > 0) {
              failures.push(
                `seed=${seed} faults=${JSON.stringify(scenario.faults)} outcome=${res.trace.final.outcome}/${res.trace.final.handover_reason} -> ${failed.map((f) => `${f.id}: ${f.detail}`).join('; ')}`,
              );
            }
          })(),
        );
      }
      await Promise.all(batch);
    }

    console.log(`[fuzz] Verified seeds ${SEED_FROM}..${SEED_TO}: ${failures.length} safe-mode invariant failures.`);
    expect(failures.slice(0, 10), failures.slice(0, 10).join('\n')).toEqual([]);
  });
});
