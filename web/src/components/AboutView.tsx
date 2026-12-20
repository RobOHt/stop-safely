export function AboutView() {
  return (
    <div className="page-stack" data-testid="about-view">
      <section className="page-intro">
        <h2>About Stop Safely</h2>
        <p>
          Stop Safely demonstrates how an AI support agent cancellation workflow can coordinate
          Shopify, ShipBob, and Gorgias without leaving money, inventory, or customer promises out
          of step when any external API fails.
        </p>
      </section>

      <div className="prose-grid">
        <section className="card">
          <div className="card-header">
            <h3 className="card-title">What is real</h3>
          </div>
          <div className="card-body">
            <ul className="prose-list">
              <li>
                <strong>The 11 step saga engine:</strong> journaled step outputs, single flight
                idempotency locking, warehouse hold before cancel, read before retry after ambiguous
                timeouts, Shopify cancel job polling, idempotent refund repair, and structured
                handover notes.
              </li>
              <li>
                <strong>The API adapters:</strong> typed clients for Shopify Admin GraphQL 2026-10,
                ShipBob Orders API 2026-07, and Gorgias REST tickets, notes, and tags over a
                swappable HTTP transport.
              </li>
              <li>
                <strong>The invariant verifier:</strong> 8 post run checks executed after every
                browser run, scenario test, fault matrix run, and seeded fuzz test.
              </li>
              <li>
                <strong>The Cloudflare Worker:</strong> production entry point in{' '}
                <span className="mono">worker/</span> backed by a Durable Object journal and alarm
                recovery.
              </li>
            </ul>
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <h3 className="card-title">What is simulated in this browser lab</h3>
          </div>
          <div className="card-body">
            <ul className="prose-list">
              <li>
                <strong>External APIs:</strong> in memory wire level simulators for Shopify,
                ShipBob, and Gorgias run directly in your browser using the exact JSON wire shapes
                defined by the saved API specifications.
              </li>
              <li>
                <strong>Virtual clock:</strong> simulated latency, throttling backoff, and
                asynchronous Shopify cancel jobs advance deterministically from the seed so runs
                finish instantly and reproduce identically.
              </li>
              <li>
                <strong>Fault injection:</strong> timeouts after commit, HTTP 503 errors, rate
                limits, packing races, failed refunds, and concurrent duplicate calls are injected
                at the HTTP transport boundary.
              </li>
              <li>
                <strong>Comparison baseline:</strong> the Plain two step action models a plain two
                step custom action (HTTP request steps) running top to bottom with no holds, loops,
                retries, or refund verification. It is not a model of Gorgias prebuilt actions.
              </li>
            </ul>
          </div>
        </section>
      </div>

      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Saved API reference sources</h3>
        </div>
        <div className="data-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>System</th>
                <th>Version / API</th>
                <th>Saved local artifact</th>
                <th>Used for</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td style={{ fontWeight: 600 }}>Shopify</td>
                <td className="mono">Admin GraphQL 2026-10</td>
                <td className="mono">schemas/shopify-admin-2026-10.introspection.json</td>
                <td>
                  Validating GetOrder, OrderCancel, GetCancelJob, and RefundCreate documents and
                  simulator response shapes.
                </td>
              </tr>
              <tr>
                <td style={{ fontWeight: 600 }}>ShipBob</td>
                <td className="mono">Orders API 2026-07</td>
                <td className="mono">docs/reference/shipbob/</td>
                <td>
                  Order lookup by ReferenceIds, bulkPlaceOnHold, bulkReleaseHold, order cancel,
                  channel headers, and x-retry-after rate limits.
                </td>
              </tr>
              <tr>
                <td style={{ fontWeight: 600 }}>Gorgias</td>
                <td className="mono">REST API</td>
                <td className="mono">docs/reference/gorgias/</td>
                <td>
                  Internal note message creation with external_id, ticket retrieval, tag updates,
                  and 429 Retry-after behavior.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Independent project notice</h3>
        </div>
        <div className="card-body">
          <p className="prose-p">
            Stop Safely is an independent engineering demonstration. It is not affiliated with,
            sponsored by, or endorsed by Gorgias, Shopify, or ShipBob. Those product names appear
            only to identify the documented APIs that the adapters target.
          </p>
          <p className="prose-p">
            Northwind Outfitters, Maya Chen, order #1042, and ticket #51842 are entirely fictional
            fixtures used to demonstrate fault handling without real merchant or shopper data.
          </p>
        </div>
      </section>
    </div>
  );
}
