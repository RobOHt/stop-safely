import type { SimResult, SystemsSnapshot } from '../../../src/core/types';
import { formatMoney } from '../format';

interface SystemCardsProps {
  result: SimResult;
  /** When playback has not finished yet, optionally show the initial snapshot. */
  showAfter?: boolean;
}

function statusBadgeTone(status: string): 'pass' | 'warn' | 'fail' | 'neutral' {
  switch (status) {
    case 'CANCELLED':
    case 'Cancelled':
    case 'SUCCESS':
    case 'REFUNDED':
      return 'pass';
    case 'OnHold':
    case 'PENDING':
    case 'AWAITING_RESPONSE':
    case 'PARTIALLY_REFUNDED':
    case 'PartiallyFulfilled':
    case 'LabeledCreated':
      return 'warn';
    case 'FAILURE':
    case 'ERROR':
    case 'Exception':
      return 'fail';
    default:
      return 'neutral';
  }
}

function DiffValue({ before, after }: { before: string; after: string }) {
  if (before === after) {
    return <span className="mono">{after}</span>;
  }
  return (
    <span className="mono">
      <span style={{ color: 'var(--ink-muted)' }}>{before}</span>
      <span className="diff-arrow">to</span>
      <strong>{after}</strong>
    </span>
  );
}

export function SystemCards({ result, showAfter = true }: SystemCardsProps) {
  const { scenario, before, mode } = result;
  const after: SystemsSnapshot = showAfter ? result.after : result.before;
  const newNotes = after.gorgias.internalNotes.slice(before.gorgias.internalNotes.length);

  return (
    <div className="systems-col" data-testid={`systems-col-${mode}`}>
      {/* Shopify Card */}
      <section className="card" aria-label="Shopify order state">
        <div className="card-header">
          <h3 className="card-title">Shopify</h3>
          <span className="card-subtitle mono">Order {scenario.order.name}</span>
        </div>
        <div className="card-body">
          <div className="kv-list">
            <div className="kv-row">
              <span className="kv-label">Order status</span>
              <span className="kv-val">
                <DiffValue
                  before={before.shopify.cancelled ? 'Cancelled' : 'Open'}
                  after={after.shopify.cancelled ? 'Cancelled' : 'Open'}
                />
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Financial</span>
              <span className="kv-val">
                <DiffValue
                  before={before.shopify.financialStatus}
                  after={after.shopify.financialStatus}
                />
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Fulfillment</span>
              <span className="kv-val">
                <DiffValue
                  before={before.shopify.fulfillmentStatus}
                  after={after.shopify.fulfillmentStatus}
                />
              </span>
            </div>
            <div className="kv-row">
              <span className="kv-label">Refunded / pending</span>
              <span className="kv-val mono">
                {formatMoney(after.shopify.refundedOrPending)} of {formatMoney(scenario.order.total)}
              </span>
            </div>
          </div>

          <div className="sub-section">
            <div className="sub-heading">Refund transactions</div>
            {after.shopify.refunds.length === 0 ? (
              <div className="note-empty">No refunds recorded.</div>
            ) : (
              after.shopify.refunds.map((ref) => (
                <div key={ref.id} className="refund-row">
                  <span className="mono">{formatMoney(ref.amount)}</span>
                  <span className={`badge badge-${statusBadgeTone(ref.status)} mono`}>
                    {ref.status}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </section>

      {/* ShipBob Card */}
      <section className="card" aria-label="ShipBob warehouse state">
        <div className="card-header">
          <h3 className="card-title">ShipBob</h3>
          <span className="card-subtitle mono">
            {scenario.warehouse ? `Order ${scenario.warehouse.orderId}` : 'Not connected'}
          </span>
        </div>
        <div className="card-body">
          {after.warehouse === null || before.warehouse === null ? (
            <div className="note-empty">Not connected for this store.</div>
          ) : (
            <>
              <div className="kv-list">
                <div className="kv-row">
                  <span className="kv-label">Order status</span>
                  <span className="kv-val">
                    <DiffValue
                      before={before.warehouse.orderStatus}
                      after={after.warehouse.orderStatus}
                    />
                  </span>
                </div>
              </div>

              <div className="sub-section">
                <div className="sub-heading">
                  Shipments ({after.warehouse.shipments.length})
                </div>
                {after.warehouse.shipments.map((sh) => {
                  const prevSh = before.warehouse?.shipments.find((s) => s.id === sh.id);
                  return (
                    <div key={sh.id} className="shipment-row">
                      <div className="shipment-top">
                        <span className="mono" style={{ fontWeight: 600 }}>
                          Shipment {sh.id}
                        </span>
                        <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                          {sh.onHold && <span className="badge badge-warn">OnHold</span>}
                          <span className={`badge badge-${statusBadgeTone(sh.status)} mono`}>
                            {prevSh && prevSh.status !== sh.status
                              ? `${prevSh.status} to ${sh.status}`
                              : sh.status}
                          </span>
                        </span>
                      </div>
                      {sh.statusDetails.length > 0 && (
                        <div className="shipment-details">
                          Details: {sh.statusDetails.join(', ')}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </section>

      {/* Gorgias Card */}
      <section className="card" aria-label="Gorgias ticket state">
        <div className="card-header">
          <h3 className="card-title">Gorgias</h3>
          <span className="card-subtitle mono">Ticket #{scenario.ticket.ticketId}</span>
        </div>
        <div className="card-body">
          <div className="sub-heading">Tags added</div>
          {after.gorgias.tags.length === 0 ? (
            <div className="note-empty">No tags added.</div>
          ) : (
            <div className="tag-list">
              {after.gorgias.tags.map((tag, idx) => (
                <span key={`${tag}-${idx}`} className="badge badge-neutral mono">
                  {tag}
                </span>
              ))}
            </div>
          )}

          <div className="sub-section">
            <div className="sub-heading">
              Internal notes ({newNotes.length})
            </div>
            {newNotes.length === 0 ? (
              <div className="note-empty">No internal note written on this ticket.</div>
            ) : (
              newNotes.map((text, idx) => (
                <div
                  key={`note-${idx}`}
                  className={`note-box${mode === 'baseline' ? ' baseline-note' : ''}`}
                  data-testid={`internal-note-${mode}`}
                >
                  {text}
                </div>
              ))
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
