# Gorgias Custom Action Setup

This guide describes how to connect Stop Safely to a Gorgias AI Agent custom action as one HTTP request step, and how to deploy the Cloudflare Worker endpoint in `worker/`.

## 1. Create the Custom Action in Gorgias

1. Open AI Agent settings and create a new Custom Action for order cancellations.
2. Enable the setting that requires the shopper to confirm before the action runs.
3. Add one HTTP request step with the settings below.

| Field | Value |
|---|---|
| Method | `POST` |
| URL | `https://<worker>.workers.dev/v1/cancel-order` |
| Header `Authorization` | `Bearer <MERCHANT_SECRET>` |
| Header `Content-Type` | `application/json` |

### JSON request body

```json
{
  "ticket_id": {{ticket.id}},
  "order_id": "{{shopify.order.id}}",
  "customer_email": "{{ticket.customer.email}}",
  "reason": "CUSTOMER",
  "shopper_confirmed": true
}
```

Business outcomes always return HTTP 200 with a JSON `ActionResponse` so Gorgias can read every output variable. HTTP 400 indicates a malformed request body and HTTP 401 indicates an invalid bearer secret.

## 2. Configure Output Variables (JSONPath)

Add the following output variables to the HTTP request step:

| Variable name | JSONPath | Description |
|---|---|---|
| `outcome` | `$.outcome` | One of `CANCELLED_REFUNDED`, `CANCELLED_REFUND_PENDING`, `ALREADY_CANCELLED`, `NOT_CANCELLABLE_SHIPPED`, `NOT_CANCELLABLE_AT_WAREHOUSE`, `IN_PROGRESS`, or `HANDED_OVER`. |
| `handover_reason` | `$.handover_reason` | Specific handover reason when `outcome` is `HANDED_OVER`, or `null`. |
| `say_to_shopper` | `$.say_to_shopper` | Factual message grounded in final Shopify and ShipBob reads. |
| `order_name` | `$.order_name` | Store order number such as `#1042`. |
| `shopify_status` | `$.shopify.status` | `OPEN`, `CANCELLED`, or `UNKNOWN`. |
| `refund_status` | `$.refund.status` | `NONE`, `PENDING`, `SUCCESS`, or `FAILED`. |
| `refund_amount` | `$.refund.amount` | Decimal amount string refunded or pending, or `null`. |
| `refund_currency` | `$.refund.currency` | Currency code such as `USD`, or `null`. |
| `warehouse_status` | `$.warehouse.status` | `NOT_CONNECTED`, `OPEN`, `ON_HOLD`, `CANCELLED`, `PARTIALLY_CANCELLED`, `IN_FULFILLMENT`, or `SHIPPED`. |
| `safe_to_retry` | `$.safe_to_retry` | Boolean indicating whether another attempt is safe because no irreversible step ran. |
| `check_again_after_seconds` | `$.check_again_after_seconds` | Seconds to wait before calling again when `outcome` is `IN_PROGRESS`. |
| `run_id` | `$.run_id` | Unique run identifier recorded in Shopify staff notes and Gorgias internal notes. |

## 3. Results Explanation for AI Agent

Paste the text below into the Results explanation for AI Agent field:

```text
Use the response fields from Stop Safely to reply to the shopper accurately:
1. Always base the shopper message on say_to_shopper. Do not promise a completed refund when refund_status is PENDING, FAILED, or NONE.
2. When outcome is IN_PROGRESS, tell the shopper the cancellation is still running and follow up after check_again_after_seconds seconds by calling this action again with the same inputs.
3. When outcome is HANDED_OVER, share say_to_shopper and hand the ticket over to the support team. Never call the action again when safe_to_retry is false.
4. When outcome is NOT_CANCELLABLE_SHIPPED or NOT_CANCELLABLE_AT_WAREHOUSE, explain that the order cannot be cancelled now and offer return guidance once it arrives.
```

## 4. Sample Responses

### Clean cancellation (`CANCELLED_REFUNDED`)

```json
{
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
}
```

### Safe handover with warehouse hold kept (`HANDED_OVER`)

```json
{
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
}
```

## 5. Deploy the Cloudflare Worker

The Worker entry point lives in `worker/src/index.ts` and uses one Durable Object (`OrderRunDO`, binding `ORDER_RUNS`) per idempotency key (`cancel:<shop>:<shopifyLegacyOrderId>`).

### Non secret environment variables (`worker/wrangler.toml`)

Configure store identifiers and merchant policy values in `worker/wrangler.toml`:

- `SHOPIFY_SHOP`: your Shopify domain such as `northwind.myshopify.com`
- `GORGIAS_DOMAIN`: your Gorgias subdomain such as `northwind.gorgias.com`
- `GORGIAS_EMAIL`: email address for Gorgias REST basic authentication
- `GORGIAS_BOT_USER_ID`: numeric Gorgias user ID used as the internal note sender
- `DEMO_MODE`: `"false"` for live stores, or `"true"` to run simulated scenarios via the `x-demo-scenario` header
- Optional policy overrides: `STORE_NAME`, `REFUND_CAP_AMOUNT`, `REFUND_CAP_CURRENCY`, `RESPONSE_BUDGET_MS`, `RESTOCK`, `NOTIFY_CUSTOMER`, `KEEP_HOLD_WHEN_SHOPIFY_REFUSES`, `PENDING_REFUND_WORDING`

### Secrets and deployment

```bash
npx wrangler secret put MERCHANT_SECRET --config worker/wrangler.toml
npx wrangler secret put SHOPIFY_TOKEN --config worker/wrangler.toml
npx wrangler secret put SHIPBOB_TOKEN --config worker/wrangler.toml
npx wrangler secret put SHIPBOB_CHANNEL_ID --config worker/wrangler.toml
npx wrangler secret put GORGIAS_API_KEY --config worker/wrangler.toml

npx wrangler deploy --config worker/wrangler.toml
```

### Testing in demo mode

When `DEMO_MODE` is `"true"`, you can exercise any named scenario locally using `npx wrangler dev --config worker/wrangler.toml` and passing the `x-demo-scenario` header (for example `refund-failed-repaired` or `shopify-refuses`) with a valid `Authorization: Bearer <MERCHANT_SECRET>` header.

## 6. Security Notes

- The Worker compares `MERCHANT_SECRET` in constant time and never echoes secrets in responses or logs.
- Every cancel request checks that `customer_email` matches the Shopify order email (trimmed and case insensitive) before making any write.
- Automated refunds above `REFUND_CAP_AMOUNT` (default `400.00 USD`) stop before modifying Shopify or ShipBob and hand the ticket over to a human agent.
- Recorded call traces redact `Authorization` and `X-Shopify-Access-Token` headers.
- Shopify repair refunds pass a deterministic `@idempotent(key:)` argument and Gorgias internal notes use `external_id` checks to avoid duplicate notes after network timeouts.
