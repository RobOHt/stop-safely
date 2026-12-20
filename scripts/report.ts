import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { validateShopifySchema } from '../src/contracts/shopify-schema';
import { simulate } from '../src/core/simulate';
import type { InvariantId, ModeTally, ReportJson, SimResult } from '../src/core/types';
import { SCENARIOS } from '../src/scenarios/catalog';
import { generateFuzzScenario } from '../src/scenarios/fuzz';
import { generateMatrixCases } from '../src/scenarios/matrix';

const FUZZ_SEED_FROM = 1;
const FUZZ_SEED_TO = 5000;

function getGitRev(): string {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

function failedInvariants(result: SimResult): InvariantId[] {
  return result.invariants.filter((inv) => !inv.ok).map((inv) => inv.id);
}

function emptyTally(): ModeTally {
  return { runs: 0, failures: 0, byInvariant: {} };
}

function recordTally(tally: ModeTally, failed: InvariantId[]): void {
  tally.runs += 1;
  if (failed.length > 0) {
    tally.failures += 1;
    for (const id of failed) {
      tally.byInvariant[id] = (tally.byInvariant[id] ?? 0) + 1;
    }
  }
}

async function main(): Promise<void> {
  const startWall = Date.now();
  const schema = validateShopifySchema();
  const schemaInvalid = schema.operations.filter((op) => !op.valid);

  let safeFailureCount = 0;
  let scenarioMismatchCount = 0;

  // 1. Named scenarios
  const scenarioRows: ReportJson['scenarios'] = [];
  for (let i = 0; i < SCENARIOS.length; i++) {
    const scenario = SCENARIOS[i]!;
    const seed = i + 1;
    const safeRes = await simulate(scenario, { mode: 'safe', seed });
    const baseRes = await simulate(scenario, { mode: 'baseline', seed });

    const safeFailed = failedInvariants(safeRes);
    const baseFailed = failedInvariants(baseRes);
    const firstResp = safeRes.trace.responses[0];
    const firstResponseMs = firstResp ? firstResp.at - safeRes.trace.startedAt : 0;

    if (safeFailed.length > 0) {
      safeFailureCount += 1;
      console.error(`[SAFE FAIL] scenario=${scenario.id} failed=${safeFailed.join(',')}`);
    }
    if (
      safeRes.trace.final.outcome !== scenario.expect.outcome ||
      safeRes.trace.final.handover_reason !== scenario.expect.handoverReason
    ) {
      scenarioMismatchCount += 1;
      console.error(
        `[SCENARIO MISMATCH] ${scenario.id}: expected ${scenario.expect.outcome}/${scenario.expect.handoverReason}, got ${safeRes.trace.final.outcome}/${safeRes.trace.final.handover_reason}`,
      );
    }

    scenarioRows.push({
      id: scenario.id,
      title: scenario.title,
      group: scenario.group,
      expected: scenario.expect,
      safe: {
        outcome: safeRes.trace.final.outcome,
        handoverReason: safeRes.trace.final.handover_reason,
        failed: safeFailed,
        firstResponseMs,
      },
      baseline: {
        outcome: baseRes.trace.final.outcome,
        handoverReason: baseRes.trace.final.handover_reason,
        failed: baseFailed,
      },
    });
  }

  // 2. Full matrix
  const matrixCases = generateMatrixCases();
  const matrixRows: ReportJson['matrix'] = [];
  let matrixBaselineFailures = 0;

  for (let i = 0; i < matrixCases.length; i++) {
    const mc = matrixCases[i]!;
    const seed = 1000 + i;
    const safeRes = await simulate(mc.scenario, { mode: 'safe', seed });
    const baseRes = await simulate(mc.scenario, { mode: 'baseline', seed });

    const safeFailed = failedInvariants(safeRes);
    const baseFailed = failedInvariants(baseRes);

    const safeTally = emptyTally();
    const baseTally = emptyTally();
    recordTally(safeTally, safeFailed);
    recordTally(baseTally, baseFailed);

    if (safeFailed.length > 0) {
      safeFailureCount += 1;
      console.error(`[SAFE FAIL] matrix=${mc.scenario.id} failed=${safeFailed.join(',')}`);
    }
    if (baseFailed.length > 0) {
      matrixBaselineFailures += 1;
    }

    matrixRows.push({
      target: mc.target,
      fault: mc.fault,
      times: mc.times,
      base: mc.base,
      safe: safeTally,
      baseline: baseTally,
    });
  }

  // 3. Seeded fuzz (5,000 runs safe + 5,000 runs baseline)
  const fuzzSafe = emptyTally();
  const fuzzBaseline = emptyTally();

  // Process in small parallel batches to stay fast without overwhelming memory.
  const BATCH = 50;
  for (let s = FUZZ_SEED_FROM; s <= FUZZ_SEED_TO; s += BATCH) {
    const end = Math.min(FUZZ_SEED_TO, s + BATCH - 1);
    const batchPromises: Promise<void>[] = [];
    for (let seed = s; seed <= end; seed++) {
      batchPromises.push(
        (async () => {
          const scenario = generateFuzzScenario(seed);
          const safeRes = await simulate(scenario, { mode: 'safe', seed });
          const baseRes = await simulate(scenario, { mode: 'baseline', seed });

          const safeFailed = failedInvariants(safeRes);
          const baseFailed = failedInvariants(baseRes);
          recordTally(fuzzSafe, safeFailed);
          recordTally(fuzzBaseline, baseFailed);

          if (safeFailed.length > 0) {
            safeFailureCount += 1;
            console.error(
              `[SAFE FAIL] fuzz seed=${seed} faults=${JSON.stringify(scenario.faults)} failed=${safeFailed.join(',')}`,
            );
          }
        })(),
      );
    }
    await Promise.all(batchPromises);
  }

  const report: ReportJson = {
    generatedAt: new Date().toISOString(),
    gitRev: getGitRev(),
    scenarios: scenarioRows,
    matrix: matrixRows,
    fuzz: {
      seedFrom: FUZZ_SEED_FROM,
      seedTo: FUZZ_SEED_TO,
      safe: fuzzSafe,
      baseline: fuzzBaseline,
    },
    schema,
  };

  const outputPath = resolve(process.cwd(), 'web', 'public', 'report.json');
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  const elapsedSec = ((Date.now() - startWall) / 1000).toFixed(2);
  console.log(`Report written to ${outputPath} in ${elapsedSec} s`);
  console.log(
    `Named scenarios (${scenarioRows.length}): safe failures=${scenarioRows.filter((r) => r.safe.failed.length > 0).length}, baseline failures=${scenarioRows.filter((r) => r.baseline.failed.length > 0).length}`,
  );
  console.log(
    `Matrix (${matrixRows.length}): safe failures=${matrixRows.filter((r) => r.safe.failures > 0).length}, baseline failures=${matrixBaselineFailures}`,
  );
  console.log(
    `Fuzz (${FUZZ_SEED_FROM}..${FUZZ_SEED_TO}): safe failures=${fuzzSafe.failures}/${fuzzSafe.runs}, baseline failures=${fuzzBaseline.failures}/${fuzzBaseline.runs}`,
  );
  console.log(
    `Shopify schema (${schema.shopifyVersion}): ${schema.operations.filter((o) => o.valid).length}/${schema.operations.length} valid`,
  );

  if (safeFailureCount > 0 || scenarioMismatchCount > 0 || schemaInvalid.length > 0) {
    process.exit(1);
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
