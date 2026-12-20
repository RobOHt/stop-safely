import type { InvariantResult } from '../../../src/core/types';

interface InvariantsStripProps {
  invariants: InvariantResult[];
  label?: string;
}

export function InvariantsStrip({ invariants, label }: InvariantsStripProps) {
  const passed = invariants.filter((i) => i.ok).length;
  const total = invariants.length;
  const allOk = passed === total;

  return (
    <section className="card invariants-section" aria-label="Invariants">
      <div className="card-header">
        <h2 className="card-title">
          {label ? `${label} invariants` : 'Safety invariants'}
        </h2>
        <span
          className={`badge ${allOk ? 'badge-pass' : 'badge-fail'} mono`}
          data-testid="invariants-summary-badge"
        >
          {passed}/{total} pass
        </span>
      </div>
      <div className="card-body">
        <div className="invariants-grid">
          {invariants.map((inv) => (
            <div
              key={inv.id}
              className={`inv-card ${inv.ok ? 'pass' : 'fail'}`}
              data-testid={`invariant-${inv.id}`}
              data-ok={inv.ok ? 'true' : 'false'}
            >
              <div className="inv-top">
                <span className="inv-title">{inv.title}</span>
                <span className={`badge ${inv.ok ? 'badge-pass' : 'badge-fail'}`}>
                  {inv.ok ? 'Pass' : 'Fail'}
                </span>
              </div>
              <div className="inv-detail">{inv.detail}</div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

interface SplitInvariantsComparisonProps {
  safeInvariants: InvariantResult[];
  baselineInvariants: InvariantResult[];
}

export function SplitInvariantsComparison({
  safeInvariants,
  baselineInvariants,
}: SplitInvariantsComparisonProps) {
  const safePass = safeInvariants.filter((i) => i.ok).length;
  const basePass = baselineInvariants.filter((i) => i.ok).length;

  return (
    <section className="card invariants-section" aria-label="Invariants comparison">
      <div className="card-header">
        <h2 className="card-title">All 8 invariants compared</h2>
        <div style={{ display: 'flex', gap: 6 }}>
          <span
            className={`badge ${safePass === safeInvariants.length ? 'badge-pass' : 'badge-fail'} mono`}
            data-testid="split-safe-score"
          >
            Stop Safely: {safePass}/{safeInvariants.length}
          </span>
          <span
            className={`badge ${basePass === baselineInvariants.length ? 'badge-pass' : 'badge-fail'} mono`}
            data-testid="split-baseline-score"
          >
            Plain two step action: {basePass}/{baselineInvariants.length}
          </span>
        </div>
      </div>
      <div className="data-table-wrap">
        <table className="split-inv-table">
          <thead>
            <tr>
              <th>Invariant</th>
              <th>Stop Safely</th>
              <th>Plain two step action</th>
            </tr>
          </thead>
          <tbody>
            {safeInvariants.map((safeInv) => {
              const baseInv = baselineInvariants.find((b) => b.id === safeInv.id);
              return (
                <tr key={safeInv.id}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{safeInv.title}</div>
                    <div className="card-subtitle mono">{safeInv.id}</div>
                  </td>
                  <td>
                    <span
                      className={`badge ${safeInv.ok ? 'badge-pass' : 'badge-fail'}`}
                      style={{ marginBottom: 4 }}
                    >
                      {safeInv.ok ? 'Pass' : 'Fail'}
                    </span>
                    <div className="inv-detail">{safeInv.detail}</div>
                  </td>
                  <td>
                    {baseInv && (
                      <>
                        <span
                          className={`badge ${baseInv.ok ? 'badge-pass' : 'badge-fail'}`}
                          style={{ marginBottom: 4 }}
                        >
                          {baseInv.ok ? 'Pass' : 'Fail'}
                        </span>
                        <div className="inv-detail">{baseInv.detail}</div>
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
