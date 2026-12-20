import { useEffect, useMemo, useState } from 'react';
import { INVARIANT_TITLES } from '../../../src/core/invariants';
import type {
  CallTarget,
  FaultKind,
  InvariantId,
  ReportJson,
} from '../../../src/core/types';
import { formatOutcome, groupLabel, outcomeTone } from '../format';
import { buildHash, navigateHash } from '../router';

const ALL_INVARIANT_IDS: readonly InvariantId[] = [
  'money_once',
  'no_refund_and_ship',
  'no_cancel_after_pack',
  'one_note_on_stop',
  'truthful_reply',
  'idempotent',
  'no_leaked_hold',
  'answers_in_budget',
];

const MATRIX_FAULT_ORDER: readonly FaultKind[] = [
  'error_before_effect',
  'error_after_effect',
  'throttled',
  'slow',
  'rejected',
  'partial',
  'job_failed',
  'job_slow',
  'refund_pending',
  'refund_failed',
  'race_packed',
];

export function ReportView() {
  const [report, setReport] = useState<ReportJson | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('./report.json')
      .then((res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} while loading ./report.json`);
        }
        return res.json() as Promise<ReportJson>;
      })
      .then((data) => {
        if (!cancelled) setReport(data);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const summary = useMemo(() => {
    if (!report) return null;
    const scenarioSafeFail = report.scenarios.filter((s) => s.safe.failed.length > 0).length;
    const scenarioBaseFail = report.scenarios.filter((s) => s.baseline.failed.length > 0).length;
    const matrixSafeFail = report.matrix.filter((m) => m.safe.failures > 0).length;
    const matrixBaseFail = report.matrix.filter((m) => m.baseline.failures > 0).length;
    const validOps = report.schema.operations.filter((o) => o.valid).length;
    return {
      scenarioSafeFail,
      scenarioBaseFail,
      matrixSafeFail,
      matrixBaseFail,
      validOps,
    };
  }, [report]);

  const matrixGrid = useMemo(() => {
    if (!report) return { targets: [] as CallTarget[], faults: [] as FaultKind[], cells: new Map<string, { runs: number; safePass: number; basePass: number }>() };
    const targetSet = new Set<CallTarget>();
    const faultSet = new Set<FaultKind>();
    const cells = new Map<string, { runs: number; safePass: number; basePass: number }>();

    for (const row of report.matrix) {
      targetSet.add(row.target);
      faultSet.add(row.fault);
      const key = `${row.target}|${row.fault}`;
      const existing = cells.get(key) ?? { runs: 0, safePass: 0, basePass: 0 };
      existing.runs += row.safe.runs;
      existing.safePass += row.safe.runs - row.safe.failures;
      existing.basePass += row.baseline.runs - row.baseline.failures;
      cells.set(key, existing);
    }

    const faults = MATRIX_FAULT_ORDER.filter((f) => faultSet.has(f));
    return { targets: Array.from(targetSet), faults, cells };
  }, [report]);

  if (error) {
    return (
      <div className="card" style={{ padding: 16, color: 'var(--fail-ink)' }}>
        Could not load test report: {error}
      </div>
    );
  }

  if (!report || !summary) {
    return (
      <div className="card" style={{ padding: 16, color: 'var(--ink-secondary)' }}>
        Loading test report from ./report.json...
      </div>
    );
  }

  return (
    <div className="page-stack" data-testid="report-view">
      <section className="page-intro">
        <h2>Test report</h2>
        <p>
          Generated from the deterministic simulation suite and Shopify GraphQL contract validator.
          Every run checks all 8 safety invariants for both Stop Safely and the Plain two step
          action.
        </p>
        <div className="card-subtitle mono" style={{ marginTop: 6 }}>
          Generated {report.generatedAt} | Git revision {report.gitRev}
        </div>
      </section>

      {/* Summary Metric Cards */}
      <div className="metrics-grid">
        <div className="metric-card" data-testid="metric-scenarios">
          <div className="metric-label">Named scenarios</div>
          <div className="metric-value">{report.scenarios.length}</div>
          <div className="metric-sub">
            <span className={`badge ${summary.scenarioSafeFail === 0 ? 'badge-pass' : 'badge-fail'}`}>
              Stop Safely: {summary.scenarioSafeFail} failures
            </span>
            <span className="badge badge-warn">
              Plain two step action: {summary.scenarioBaseFail} failures
            </span>
          </div>
        </div>

        <div className="metric-card" data-testid="metric-matrix">
          <div className="metric-label">Fault matrix</div>
          <div className="metric-value">{report.matrix.length} runs</div>
          <div className="metric-sub">
            <span className={`badge ${summary.matrixSafeFail === 0 ? 'badge-pass' : 'badge-fail'}`}>
              Stop Safely: {summary.matrixSafeFail} failures
            </span>
            <span className="badge badge-warn">
              Plain two step action: {summary.matrixBaseFail} failures
            </span>
          </div>
        </div>

        <div className="metric-card" data-testid="metric-fuzz">
          <div className="metric-label">
            Seeded fuzz (seeds {report.fuzz.seedFrom} to {report.fuzz.seedTo})
          </div>
          <div className="metric-value">{report.fuzz.safe.runs.toLocaleString()} runs</div>
          <div className="metric-sub">
            <span className={`badge ${report.fuzz.safe.failures === 0 ? 'badge-pass' : 'badge-fail'}`}>
              Stop Safely: {report.fuzz.safe.failures} failures
            </span>
            <span className="badge badge-fail">
              Plain two step action: {report.fuzz.baseline.failures.toLocaleString()} failures
            </span>
          </div>
        </div>

        <div className="metric-card" data-testid="metric-schema">
          <div className="metric-label">Shopify {report.schema.shopifyVersion} schema</div>
          <div className="metric-value">
            {summary.validOps}/{report.schema.operations.length} valid
          </div>
          <div className="metric-sub">
            <span className="badge badge-pass">Introspection validated</span>
          </div>
        </div>
      </div>

      {/* Named Scenarios Table */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Named scenarios ({report.scenarios.length})</h3>
          <span className="card-subtitle">
            Click any row to open it side by side in the interactive lab
          </span>
        </div>
        <div className="data-table-wrap">
          <table className="data-table" data-testid="report-scenarios-table">
            <thead>
              <tr>
                <th>Scenario</th>
                <th>Group</th>
                <th>Stop Safely outcome</th>
                <th>First answer</th>
                <th>Stop Safely invariants</th>
                <th>Plain two step action outcome</th>
                <th>Plain two step action failures</th>
              </tr>
            </thead>
            <tbody>
              {report.scenarios.map((row) => (
                <tr
                  key={row.id}
                  className="clickable-row"
                  data-testid={`report-scenario-row-${row.id}`}
                  onClick={() =>
                    navigateHash(buildHash('lab', { scenario: row.id, mode: 'split' }))
                  }
                >
                  <td>
                    <div style={{ fontWeight: 600 }}>{row.title}</div>
                    <div className="card-subtitle mono">{row.id}</div>
                  </td>
                  <td>{groupLabel(row.group)}</td>
                  <td>
                    <span className={`badge badge-${outcomeTone(row.safe.outcome)}`}>
                      {formatOutcome(row.safe.outcome)}
                    </span>
                    {row.safe.handoverReason && (
                      <div className="card-subtitle mono" style={{ marginTop: 2 }}>
                        {row.safe.handoverReason}
                      </div>
                    )}
                  </td>
                  <td className="mono">{(row.safe.firstResponseMs / 1000).toFixed(2)}s</td>
                  <td>
                    <span
                      className={`badge ${row.safe.failed.length === 0 ? 'badge-pass' : 'badge-fail'}`}
                    >
                      {row.safe.failed.length === 0
                        ? '8/8 pass'
                        : `${row.safe.failed.length} failed`}
                    </span>
                  </td>
                  <td>
                    <span className={`badge badge-${outcomeTone(row.baseline.outcome)}`}>
                      {formatOutcome(row.baseline.outcome)}
                    </span>
                  </td>
                  <td>
                    {row.baseline.failed.length === 0 ? (
                      <span className="badge badge-pass">8/8 pass</span>
                    ) : (
                      <div className="tag-list">
                        {row.baseline.failed.map((inv) => (
                          <span key={inv} className="badge badge-fail mono">
                            {inv}
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Target by Fault Matrix Grid */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Target by fault matrix ({report.matrix.length} runs)</h3>
          <span className="card-subtitle">
            Each cell shows pass counts across 1x and 3x fault counts on 1 and 2 shipment orders
            (Safe / Baseline)
          </span>
        </div>
        <div className="data-table-wrap">
          <table className="data-table" data-testid="report-matrix-table">
            <thead>
              <tr>
                <th>Call target</th>
                {matrixGrid.faults.map((fault) => (
                  <th key={fault} className="mono" style={{ textAlign: 'center' }}>
                    {fault}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {matrixGrid.targets.map((target) => (
                <tr key={target}>
                  <td className="mono" style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>
                    {target}
                  </td>
                  {matrixGrid.faults.map((fault) => {
                    const cell = matrixGrid.cells.get(`${target}|${fault}`);
                    if (!cell) {
                      return (
                        <td key={fault} className="matrix-cell matrix-cell-na">
                          n/a
                        </td>
                      );
                    }
                    const bothPerfect =
                      cell.safePass === cell.runs && cell.basePass === cell.runs;
                    return (
                      <td
                        key={fault}
                        className={`matrix-cell ${bothPerfect ? 'matrix-cell-ok' : 'matrix-cell-diff'}`}
                        title={`Stop Safely: ${cell.safePass}/${cell.runs} pass. Plain two step action: ${cell.basePass}/${cell.runs} pass.`}
                      >
                        {cell.safePass}/{cell.runs} | {cell.basePass}/{cell.runs}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Fuzz Failure Breakdown by Invariant */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">
            Fuzz invariant breakdown ({report.fuzz.safe.runs.toLocaleString()} seeded runs)
          </h3>
          <span className="card-subtitle">
            Random plans of 1 to 4 faults across seeds {report.fuzz.seedFrom} to{' '}
            {report.fuzz.seedTo}
          </span>
        </div>
        <div className="data-table-wrap">
          <table className="data-table" data-testid="report-fuzz-table">
            <thead>
              <tr>
                <th>Invariant</th>
                <th>ID</th>
                <th>Stop Safely failures</th>
                <th>Plain two step action failures</th>
                <th>Plain two step failure rate</th>
              </tr>
            </thead>
            <tbody>
              {ALL_INVARIANT_IDS.map((invId) => {
                const safeCount = report.fuzz.safe.byInvariant[invId] ?? 0;
                const baseCount = report.fuzz.baseline.byInvariant[invId] ?? 0;
                const rate =
                  report.fuzz.baseline.runs > 0
                    ? ((baseCount / report.fuzz.baseline.runs) * 100).toFixed(2)
                    : '0.00';
                return (
                  <tr key={invId}>
                    <td style={{ fontWeight: 600 }}>{INVARIANT_TITLES[invId]}</td>
                    <td className="mono">{invId}</td>
                    <td>
                      <span
                        className={`badge ${safeCount === 0 ? 'badge-pass' : 'badge-fail'} mono`}
                      >
                        {safeCount}
                      </span>
                    </td>
                    <td>
                      <span
                        className={`badge ${baseCount === 0 ? 'badge-pass' : 'badge-fail'} mono`}
                      >
                        {baseCount.toLocaleString()}
                      </span>
                    </td>
                    <td className="mono">{rate}%</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      {/* Shopify Schema Validation Table */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">
            Shopify Admin GraphQL {report.schema.shopifyVersion} schema validation
          </h3>
          <span className="card-subtitle">
            Validated offline against schemas/shopify-admin-2026-10.introspection.json
          </span>
        </div>
        <div className="data-table-wrap">
          <table className="data-table" data-testid="report-schema-table">
            <thead>
              <tr>
                <th>Operation</th>
                <th>Status</th>
                <th>Validation errors</th>
              </tr>
            </thead>
            <tbody>
              {report.schema.operations.map((op) => (
                <tr key={op.name}>
                  <td className="mono" style={{ fontWeight: 600 }}>
                    {op.name}
                  </td>
                  <td>
                    <span className={`badge ${op.valid ? 'badge-pass' : 'badge-fail'}`}>
                      {op.valid ? 'Valid' : 'Invalid'}
                    </span>
                  </td>
                  <td>{op.errors.length === 0 ? 'None' : op.errors.join('; ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
