import { useState } from 'react';

const HTTP_STEP_BODY = `{
  "ticket_id": {{ticket.id}},
  "order_id": "{{shopify.order.id}}",
  "customer_email": "{{ticket.customer.email}}",
  "reason": "CUSTOMER",
  "shopper_confirmed": true
}`;

const AI_RESULTS_EXPLANATION = `Use the response fields from Stop Safely to reply to the shopper accurately:
1. Always base the shopper message on say_to_shopper. Do not promise a completed refund when refund.status is PENDING, FAILED, or NONE.
2. When outcome is IN_PROGRESS, tell the shopper the cancellation is still running and follow up after check_again_after_seconds seconds by calling this action again with the same inputs.
3. When outcome is HANDED_OVER, share say_to_shopper and hand the ticket over to the support team. Never call the action again when safe_to_retry is false.
4. When outcome is NOT_CANCELLABLE_SHIPPED or NOT_CANCELLABLE_AT_WAREHOUSE, explain that the order cannot be cancelled now and offer return guidance once it arrives.`;

const SAMPLE_RESPONSE_SUCCESS = `{
  "outcome": "CANCELLED_REFUNDED",
  "handover_reason": null,
  "say_to_shopper": "Your order #1042 is cancelled, and your refund of 86.00 USD has been sent to your original payment method. You will also get a confirmation email.",
  "order_name": "#1042",
  "shopify": { "status": "CANCELLED" },
  "refund": { "status": "SUCCESS", "amount": "86.00", "currency": "USD" },
  "warehouse": { "status": "CANCELLED" },
  "safe_to_retry": false,
  "check_again_after_seconds": null,
  "run_id": "run_0001_1"
}`;

const SAMPLE_RESPONSE_HANDOVER = `{
  "outcome": "HANDED_OVER",
  "handover_reason": "SHOPIFY_CANCEL_FAILED",
  "say_to_shopper": "I've paused your order #1042 at our warehouse so it won't ship, and our team will finish the cancellation and follow up by email. You haven't been refunded yet.",
  "order_name": "#1042",
  "shopify": { "status": "OPEN" },
  "refund": { "status": "NONE", "amount": null, "currency": null },
  "warehouse": { "status": "ON_HOLD" },
  "safe_to_retry": false,
  "check_again_after_seconds": null,
  "run_id": "run_0001_1"
}`;

const WRANGLER_COMMANDS = `# Set required secrets in Cloudflare Workers
npx wrangler secret put MERCHANT_SECRET --config worker/wrangler.toml
npx wrangler secret put SHOPIFY_TOKEN --config worker/wrangler.toml
npx wrangler secret put SHIPBOB_TOKEN --config worker/wrangler.toml
npx wrangler secret put SHIPBOB_CHANNEL_ID --config worker/wrangler.toml
npx wrangler secret put GORGIAS_API_KEY --config worker/wrangler.toml

# Deploy the Worker and Durable Object migration
npx wrangler deploy --config worker/wrangler.toml`;

const OUTPUT_VARIABLES: { name: string; jsonPath: string; description: string }[] = [
  { name: 'outcome', jsonPath: '$.outcome', description: 'Final business outcome code.' },
  {
    name: 'handover_reason',
    jsonPath: '$.handover_reason',
    description: 'Specific reason when outcome is HANDED_OVER, otherwise null.',
  },
  {
    name: 'say_to_shopper',
    jsonPath: '$.say_to_shopper',
    description: 'Factual reply grounded in final Shopify and ShipBob state.',
  },
  {
    name: 'shopify_status',
    jsonPath: '$.shopify.status',
    description: 'OPEN, CANCELLED, or UNKNOWN from the final Shopify read.',
  },
  {
    name: 'refund_status',
    jsonPath: '$.refund.status',
    description: 'NONE, PENDING, SUCCESS, or FAILED.',
  },
  {
    name: 'refund_amount',
    jsonPath: '$.refund.amount',
    description: 'Decimal amount string refunded or pending, or null.',
  },
  {
    name: 'warehouse_status',
    jsonPath: '$.warehouse.status',
    description: 'NOT_CONNECTED, OPEN, ON_HOLD, CANCELLED, PARTIALLY_CANCELLED, IN_FULFILLMENT, or SHIPPED.',
  },
  {
    name: 'safe_to_retry',
    jsonPath: '$.safe_to_retry',
    description: 'True only when no irreversible write occurred.',
  },
  {
    name: 'check_again_after_seconds',
    jsonPath: '$.check_again_after_seconds',
    description: 'Seconds to wait before following up when outcome is IN_PROGRESS.',
  },
  {
    name: 'run_id',
    jsonPath: '$.run_id',
    description: 'Unique run identifier matched against the Shopify staff note and Gorgias external_id.',
  },
];

function CopyCodeBlock({ title, code }: { title: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      void navigator.clipboard.writeText(code).then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      });
    }
  };

  return (
    <div className="code-block-wrap">
      <div className="code-block-header">
        <span>{title}</span>
        <button type="button" className="btn btn-sm" onClick={handleCopy}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="code-pre">{code}</pre>
    </div>
  );
}

export function InstallView() {
  return (
    <div className="page-stack" data-testid="install-view">
      <section className="page-intro">
        <h2>Gorgias setup</h2>
        <p>
          Stop Safely plugs into a single HTTP request step inside a Gorgias AI Agent custom action.
          Turn on shopper validation before the action runs so the shopper explicitly confirms the
          cancellation request.
        </p>
      </section>

      <div className="prose-grid">
        <section className="card">
          <div className="card-header">
            <h3 className="card-title">1. HTTP request step configuration</h3>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="kv-list">
              <div className="kv-row">
                <span className="kv-label">Method</span>
                <span className="kv-val mono">POST</span>
              </div>
              <div className="kv-row">
                <span className="kv-label">URL</span>
                <span className="kv-val mono">
                  https://&lt;worker&gt;.workers.dev/v1/cancel-order
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-label">Header 1</span>
                <span className="kv-val mono">Authorization: Bearer &lt;MERCHANT_SECRET&gt;</span>
              </div>
              <div className="kv-row">
                <span className="kv-label">Header 2</span>
                <span className="kv-val mono">Content-Type: application/json</span>
              </div>
            </div>
            <p className="prose-p">
              Business outcomes always return HTTP 200 so Gorgias parses every output variable
              cleanly. HTTP 400 indicates a malformed JSON body and HTTP 401 indicates an invalid
              secret.
            </p>
            <CopyCodeBlock title="JSON request body (Gorgias variables)" code={HTTP_STEP_BODY} />
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <h3 className="card-title">2. Results explanation for AI Agent</h3>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <p className="prose-p">
              Paste this guidance into the custom action Results explanation field so AI Agent reads
              the structured outcome instead of guessing.
            </p>
            <CopyCodeBlock
              title="Results explanation prompt"
              code={AI_RESULTS_EXPLANATION}
            />
          </div>
        </section>
      </div>

      <section className="card">
        <div className="card-header">
          <h3 className="card-title">3. Output variables (JSONPath)</h3>
        </div>
        <div className="data-table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Variable name</th>
                <th>JSONPath</th>
                <th>Meaning</th>
              </tr>
            </thead>
            <tbody>
              {OUTPUT_VARIABLES.map((v) => (
                <tr key={v.name}>
                  <td className="mono" style={{ fontWeight: 600 }}>
                    {v.name}
                  </td>
                  <td className="mono">{v.jsonPath}</td>
                  <td>{v.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <div className="prose-grid">
        <section className="card">
          <div className="card-header">
            <h3 className="card-title">Sample response: clean cancellation</h3>
          </div>
          <div className="card-body">
            <CopyCodeBlock title="HTTP 200 ActionResponse (CANCELLED_REFUNDED)" code={SAMPLE_RESPONSE_SUCCESS} />
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <h3 className="card-title">Sample response: safe handover with hold</h3>
          </div>
          <div className="card-body">
            <CopyCodeBlock title="HTTP 200 ActionResponse (HANDED_OVER)" code={SAMPLE_RESPONSE_HANDOVER} />
          </div>
        </section>
      </div>

      <div className="prose-grid">
        <section className="card">
          <div className="card-header">
            <h3 className="card-title">4. Deploy the Cloudflare Worker</h3>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <p className="prose-p">
              The Worker in <span className="mono">worker/</span> stores one Durable Object journal
              per idempotency key (<span className="mono">cancel:&lt;shop&gt;:&lt;orderId&gt;</span>)
              for single flight locking, background job continuation, and alarm recovery.
            </p>
            <p className="prose-p">
              Set non secret configuration in <span className="mono">worker/wrangler.toml</span>{' '}
              (<span className="mono">SHOPIFY_SHOP</span>, <span className="mono">GORGIAS_DOMAIN</span>,{' '}
              <span className="mono">GORGIAS_EMAIL</span>, <span className="mono">GORGIAS_BOT_USER_ID</span>,
              and set <span className="mono">DEMO_MODE = "false"</span> for live traffic). When{' '}
              <span className="mono">DEMO_MODE = "true"</span>, pass an{' '}
              <span className="mono">x-demo-scenario</span> header to exercise simulated scenarios
              without live store credentials.
            </p>
            <CopyCodeBlock title="Wrangler secrets and deploy" code={WRANGLER_COMMANDS} />
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <h3 className="card-title">5. Security and operational controls</h3>
          </div>
          <div className="card-body">
            <ul className="prose-list">
              <li>
                Bearer token verification uses constant time byte comparison and never echoes secret
                values in error payloads or logs.
              </li>
              <li>
                The engine verifies that the Gorgias ticket email matches the Shopify order email
                (trimmed and case insensitive) before touching any warehouse or payment state.
              </li>
              <li>
                Orders above the configured <span className="mono">REFUND_CAP_AMOUNT</span> (default
                400.00 USD) hand over immediately without modifying the order.
              </li>
              <li>
                Recorded call traces strip <span className="mono">Authorization</span> and{' '}
                <span className="mono">X-Shopify-Access-Token</span> headers before storage.
              </li>
              <li>
                Every Shopify repair refund uses a deterministic{' '}
                <span className="mono">@idempotent(key:)</span> value and every Gorgias internal
                note uses <span className="mono">external_id</span> deduplication.
              </li>
            </ul>
          </div>
        </section>
      </div>
    </div>
  );
}
