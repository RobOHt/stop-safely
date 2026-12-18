# Stop Safely: specification

Source of truth for behaviour, contracts and screens. `src/core/types.ts` is the code contract. When behaviour changes, update this file in the same change.

## 1. What it is

A cancel and refund action for AI support agents, built to be called by one HTTP request step of a Gorgias AI Agent custom action. A shopper asks to cancel, AI Agent confirms, calls the action, and the action cancels the order in Shopify and at the warehouse (ShipBob), refunds the original payment, and writes the result to the Gorgias ticket. Any step can break. Whatever breaks, the action never leaves the systems split: money moves at most once, nothing ships after money moved, nothing is cancelled after the warehouse packed it, the shopper is told only what is true, and a person who picks up a stopped run gets one internal note saying what changed, what did not, and what to click next.

The public demo runs the real engine and the real adapters in the browser against wire level simulators of Shopify Admin GraphQL 2026-10, ShipBob API 2026-07 and the Gorgias REST API, with faults you can inject at every call. A plain two step custom action (section 6) runs against the same faults for comparison.

Independent project, not affiliated with or endorsed by Gorgias, Shopify or ShipBob. No logos or look alike UI. The store in the demo is fictional ("Northwind Outfitters").

## 2. Facts about the real systems this relies on

Sources are saved in `docs/reference/` (fetched by `npm run schemas`) and in the research notes behind this project.

- **Gorgias custom actions.** Steps run top to bottom. "If AI Agent fails to complete a step, the Action stops and no further steps are performed. The ticket is handed over to your team to complete." A run where early steps succeeded is logged as Error and is "partially successful". The failure note links to the event log. HTTP request steps take a URL, method, headers, a JSON body with inserted variables, output variables by JSONPath and a free text "Results explanation for AI Agent". No retries, timeouts or idempotency are documented for HTTP steps. AI Agent can follow up on order info "up to 3 times" instead of handing over. AI Agent refunds are not capped and record no reason.
- **Shopify Admin GraphQL 2026-10.** `orderCancel(orderId, reason, restock, refundMethod, notifyCustomer, staffNote)` returns `job` and `jobResult` (`OrderCancelJobResult` with `done`, `status` STARTED, SUCCEEDED or FAILED, `errors`), and `orderCancelUserErrors`. You poll `node(id)` until done. It refuses orders with pending authorizations. `refundCreate` requires `@idempotent(key:)` (keys live 24 hours, same key and variables returns the cached result, same key with other variables gives IDEMPOTENCY_KEY_PARAMETER_MISMATCH). Refund transactions have status SUCCESS, PENDING, FAILURE, ERROR, AWAITING_RESPONSE or UNKNOWN, so a refund that exists is not proof money moved. Business errors arrive as HTTP 200 with userErrors, throttling as HTTP 200 with `errors[].extensions.code = THROTTLED`, and "a server error can happen after the mutation has saved its changes", so after an ambiguous mutation you read state before retrying. The schema is validated in tests against `schemas/shopify-admin-2026-10.introspection.json`.
- **ShipBob 2026-07.** `GET /2026-07/order?ReferenceIds=<shopify legacy id>` finds the order. Shipment status is one of None, Processing, Completed, Exception, OnHold, Cancelled, CleanSweeped, LabeledCreated, ImportReview, and picking or packing shows in `status_details`. `POST /2026-07/shipment:bulkPlaceOnHold` and `:bulkReleaseHold` return per shipment results, already on hold is an idempotent success, and packed or shipped shipments fail with SHIPMENT_ALREADY_PACKED or SHIPMENT_SHIPPED. `POST /2026-07/order/{id}:cancel` (header `shipbob_channel_id`) returns `status` Success, Failure or PartialSuccess with `canceled_shipment_results`. Rate limit 150 per minute, 429 with `x-retry-after`.
- **Gorgias REST.** Internal note: `POST /api/tickets/{id}/messages` with `channel: "internal-note"`, `from_agent: true`, `via: "api"`, `sender: {id}` (an existing user), `body_text`, `body_html`, `external_id`. Tags: `POST /api/tickets/{id}/tags` with `{"names": [...]}`. Basic auth (email and API key), 40 requests per 20 seconds per key, 429 with `Retry-after` in seconds.

## 3. The action contract

`POST /v1/cancel-order` with `Authorization: Bearer <merchant secret>` and a JSON body `CancelRequest` (`ticket_id`, `order_id`, `customer_email`, `reason`, `shopper_confirmed`). It always answers HTTP 200 with an `ActionResponse` for business outcomes, so AI Agent can read output variables. 400 means a malformed body, 401 a wrong secret. See `docs/gorgias-setup.md` for the exact action configuration.

- **Idempotency key** = `cancel:<shop domain>:<shopify legacy order id>`. One cancel per order, whichever ticket asks.
- **Repeated calls.** If a run for the key is in progress, answer IN_PROGRESS at once (check again in 10 seconds). If it finished, answer the stored response (via `duplicate` or `follow_up`) without touching any system. If it finished with `safe_to_retry: true` (nothing irreversible happened), a new call starts a fresh attempt.
- **Response budget.** The synchronous answer comes within `policy.responseBudgetMs` (8 seconds). Work that runs past it continues in the background and the answer is IN_PROGRESS with `check_again_after_seconds: 30`.

## 4. The safe algorithm

Steps run in this order. Every external call goes through a port, every attempt is recorded in the trace, and every step's output is journaled so a resumed run skips completed steps. Retries: reads and idempotent writes retry up to 3 attempts with backoff 300 ms then 900 ms (throttled waits `retryAfterMs`), always within the budget. Non idempotent writes are never blindly retried: after `unknown_effect` the engine reads state first.

| # | Step id | Calls | Behaviour |
|---|---|---|---|
| 1 | `confirm` | none | `shopper_confirmed` false: stop, HANDED_OVER NOT_CONFIRMED (no writes, safe to retry). |
| 2 | `read_order` | shopify.getOrder | not_found or email mismatch (trimmed, case insensitive): HANDED_OVER IDENTITY_MISMATCH. Cancelled already (and not by this run): ALREADY_CANCELLED. FULFILLED or PARTIALLY_FULFILLED: NOT_CANCELLABLE_SHIPPED. Total above `refundCap`: HANDED_OVER REFUND_CAP. Errors after retries: HANDED_OVER DEPENDENCY_DOWN (safe to retry). |
| 3 | `find_warehouse` | warehouse.findOrder | No warehouse port or no order: continue without warehouse steps (state NOT_CONNECTED). Any shipment in `tooLateStatuses` or with "Packed" in status details: NOT_CANCELLABLE_AT_WAREHOUSE. Any Exception: HANDED_OVER WAREHOUSE_EXCEPTION. All shipments Cancelled: skip hold and warehouse cancel. |
| 4 | `hold` | warehouse.hold | Hold every shipment not yet Cancelled. The hold is the real "too late?" check, because a packed shipment refuses it. All ok: continue. Any SHIPMENT_ALREADY_PACKED or SHIPMENT_SHIPPED: release the ones this run held (compensation), then NOT_CANCELLABLE_AT_WAREHOUSE. `unknown_effect` or transient: read the order to see which are OnHold, hold the rest again (idempotent). Still failing: release what this run held, HANDED_OVER DEPENDENCY_DOWN (safe to retry). |
| 5 | `cancel_shopify` | shopify.orderCancel | `refund: true`, `restock` and `notifyCustomer` from policy, `staffNote: "stop-safely run <runId>"`. Rejected (userErrors, for example pending authorizations): nothing changed in Shopify. Keep the holds when `keepHoldWhenShopifyRefuses` (else release them), HANDED_OVER SHOPIFY_CANCEL_FAILED. `unknown_effect` or 5xx: re-read the order every second for up to 6 seconds. Cancelled: continue (no job to poll). Still open: call orderCancel once more. A rejection saying it is already cancelled counts as cancelled after a re-read. |
| 6 | `confirm_cancel` | shopify.getCancelJob | Poll every 1 second. SUCCEEDED: continue. FAILED: re-read the order to confirm it is still open, then the same as rejected in step 5. Still STARTED when the budget runs out: answer IN_PROGRESS and keep polling in the background (up to 120 seconds, then HANDED_OVER STATE_UNKNOWN). |
| 7 | `verify_refund` | shopify.getOrder | Look at REFUND transactions created after the run started. SUCCESS: refund SUCCESS. PENDING or AWAITING_RESPONSE: refund PENDING. FAILURE, ERROR or no refund at all: go to step 8. Expected amount = total minus amount refunded before the run. |
| 8 | `repair_refund` | shopify.refundCreate | Only when step 7 found no good refund. Key `refund:<runId>:<n>`, n starts at 1. `unknown_effect`, transient or throttled: retry with the same key (that is what the key is for). A completed refund whose transaction FAILED: one more attempt with n+1. Still failing: refund FAILED, continue to step 9 (the order is already cancelled in Shopify, so the warehouse must stop it too), then HANDED_OVER REFUND_FAILED. |
| 9 | `cancel_warehouse` | warehouse.cancel | Success: warehouse CANCELLED. PartialSuccess: the failed shipments stay on hold, HANDED_OVER WAREHOUSE_PARTIAL_CANCEL. Failure, `unknown_effect` or transient: read the order. Cancelled: fine. Otherwise call cancel once more, then keep the hold and HANDED_OVER WAREHOUSE_CANCEL_FAILED. |
| 10 | `record` | gorgias.getTicket, gorgias.addNote, gorgias.addTags | Exactly one internal note per finished run (short for success, full for stops), with `external_id` = run id, plus tags. Throttled: wait and retry. `unknown_effect`: call hasNote before writing again. Gorgias down past the budget: answer the shopper anyway and keep retrying in the background (the note's `written` flag becomes true when it lands). |
| 11 | `respond` | none | Build the ActionResponse from what the systems now show (section 5). |

Compensation summary. The only reversible write is the warehouse hold, and it is the safety net. It is released when the run stops before any irreversible step (too late, dependency down, and Shopify refused when the policy says release). It is kept whenever Shopify has cancelled or refunded and the warehouse cancel did not finish, and whenever Shopify refused and the policy says keep, and the note then names every held shipment and says not to release it.

## 5. Outcomes, replies, tags and the note

`say_to_shopper` is built from structured claims so the truthfulness check (section 8) can compare claims with the systems. Copy follows the style rules in AGENTS.md. `{amount}` is formatted like "86.00 USD".

| Outcome | Reason | say_to_shopper | Claims | Tags |
|---|---|---|---|---|
| CANCELLED_REFUNDED | | Your order {name} is cancelled, and your refund of {amount} has been sent to your original payment method. You will also get a confirmation email. | order_cancelled, refund_sent | stop-safely, stop-safely/cancelled |
| CANCELLED_REFUND_PENDING | | Your order {name} is cancelled, and a refund of {amount} to your original payment method has been started. {pendingRefundWording} | order_cancelled, refund_started | stop-safely, stop-safely/refund-pending |
| ALREADY_CANCELLED | | Your order {name} was already cancelled. (Plus the refund sentence that matches its refunds.) | order_cancelled, and refund_sent or refund_started or nothing | stop-safely, stop-safely/already-cancelled |
| NOT_CANCELLABLE_SHIPPED | | Your order {name} has already shipped, so it can no longer be cancelled. Once it arrives, you can start a return. | nothing_changed, already_shipped | stop-safely, stop-safely/not-cancellable |
| NOT_CANCELLABLE_AT_WAREHOUSE | | Your order {name} is already being packed at our warehouse, so it can no longer be cancelled. Once it arrives, you can start a return. | nothing_changed, being_packed | stop-safely, stop-safely/not-cancellable |
| IN_PROGRESS | | I'm cancelling your order {name} now. It is taking a little longer than usual, and I'll confirm here as soon as it is done. | in_progress | none until the final outcome |
| HANDED_OVER | NOT_CONFIRMED | Before I cancel order {name}, can you confirm you want to cancel it? | nothing_changed | stop-safely, stop-safely/handover, stop-safely/handover-not-confirmed |
| HANDED_OVER | IDENTITY_MISMATCH, REFUND_CAP, WAREHOUSE_EXCEPTION, DEPENDENCY_DOWN | I've passed your request to cancel order {name} to our team, and they will follow up by email. Nothing has been changed on your order yet. | nothing_changed | stop-safely, stop-safely/handover, stop-safely/handover-<reason in kebab case> |
| HANDED_OVER | SHOPIFY_CANCEL_FAILED with hold kept | I've paused your order {name} at our warehouse so it won't ship, and our team will finish the cancellation and follow up by email. You haven't been refunded yet. | held_at_warehouse, not_refunded_yet | as above |
| HANDED_OVER | SHOPIFY_CANCEL_FAILED with hold released | I've passed your request to cancel order {name} to our team, and they will follow up by email. Nothing has been changed on your order yet. | nothing_changed | as above |
| HANDED_OVER | REFUND_FAILED | Your order {name} is cancelled, but the refund didn't go through automatically. Our team will send your refund of {amount} and confirm by email. | order_cancelled, not_refunded_yet | as above |
| HANDED_OVER | WAREHOUSE_CANCEL_FAILED | Your order {name} is cancelled, and your refund of {amount} has been {sent / started}. Our team is making sure the warehouse doesn't ship it and will confirm by email. | order_cancelled, refund_sent or refund_started, held_at_warehouse | as above |
| HANDED_OVER | WAREHOUSE_PARTIAL_CANCEL | Your order {name} is cancelled, and your refund of {amount} has been {sent / started}. One package was already in progress at our warehouse, and our team will make sure it doesn't ship and confirm by email. | order_cancelled, refund_sent or refund_started, held_at_warehouse | as above |
| HANDED_OVER | STATE_UNKNOWN | I've passed your request to cancel order {name} to our team, and they will confirm what happened by email. | none | as above |

The ActionResponse fields `shopify.status`, `refund.status`, `refund.amount`, `warehouse.status` and `safe_to_retry` are filled from the final reads, not from what the run intended.

**Internal note for a stop** (text and HTML with the same content). Sections in this order:

1. Headline: "Stop Safely handed this over: <plain reason>." and "Order #1042, run <runId>".
2. "Where things stand now": one line per system with times (store time, 24 hour clock): Shopify (open or cancelled, job status, each refund with amount and transaction status and gateway error), ShipBob (order id, each shipment id with status and whether this run put it on hold), and what the shopper was told (quoted).
3. "What to do next": a numbered list of exact actions with system, screen and amount, for example "In Shopify, open order #1042 and refund 86.00 USD to the original payment method."
4. "Do not": what would make it worse, for example "Do not release the hold on ShipBob shipment 7002. The order is already refunded in Shopify." and "Do not run the AI action again for this order." when `safe_to_retry` is false.
5. "What the action did": one line per step with time and result, including compensations.

A success note is two lines: what was done in each system, and the run id.

## 6. The baseline: a plain two step custom action

What the HTTP step editor can express without middleware: steps top to bottom, no loops, no retries, stop at the first failure.

1. `warehouse.findOrder` then `warehouse.cancel` (ShipBob cancel order). Success when the HTTP status is 2xx and `status` is Success.
2. `shopify.orderCancel` with refund. Success when HTTP 200 and `orderCancelUserErrors` is empty. The job is not polled (no loops), and the refund is not checked.
3. On success AI Agent replies "Your order {name} is cancelled and refunded. You'll get a confirmation email." (claims order_cancelled, refund_sent). On the first failed step it stops, Gorgias adds its own note "AI Agent failed to perform one or more Action steps and handed over the ticket to your team" (with the event log link) and the tag `ai_failed_action`, and AI Agent replies "I've passed this to our team, and they will follow up by email." (no claims).

There is no idempotency (a duplicate call runs both steps again), no throttling wait (a 429 is a failed step) and no budget handling. The UI and README call it "a plain two step custom action (HTTP request steps)" and never describe it as how Gorgias's prebuilt actions work.

## 7. Simulators

`src/sim` builds a `SimWorld` from a Scenario and a seed. The transport routes by host (`northwind.myshopify.com`, `api.shipbob.com`, `northwind.gorgias.com`), executes the request against in memory state, applies faults and records a CallRecord. Responses have the real wire shapes (Shopify GraphQL JSON with `data`, `errors` and `extensions.cost`; ShipBob JSON per the 2026-07 reference; Gorgias JSON per its reference). The virtual clock advances by each call's latency, and background processes (cancel jobs) progress with the clock.

Latencies (virtual ms, drawn from the seed): Shopify reads 180 to 320, orderCancel 350 to 600, refundCreate 500 to 900; cancel jobs finish 1,200 to 2,800 ms after the mutation; ShipBob reads 250 to 450, writes 300 to 800; Gorgias 150 to 400.

Default behaviour without faults: refunds through `shopify_payments` are SUCCESS, through `paypal` PENDING. An order with `hasPendingAuthorization` is refused by orderCancel with code INVALID ("Cannot cancel an order with pending payment authorizations."). A shipment whose details include "Packed" or whose status is LabeledCreated or Completed refuses a hold with SHIPMENT_ALREADY_PACKED or SHIPMENT_SHIPPED. Cancelling a ShipBob order cancels every shipment that is Processing or OnHold.

| Fault | Wire behaviour |
|---|---|
| error_before_effect | Shopify: HTTP 503. ShipBob and Gorgias: HTTP 503 with a JSON error. Nothing changes. |
| error_after_effect | The write is applied, then the transport throws TransportError timeout after 3,000 ms. |
| throttled | Shopify: HTTP 200 with `errors[0].extensions.code = "THROTTLED"` and cost extensions. ShipBob: 429 with `x-retry-after: 2` and its message body. Gorgias: 429 with `Retry-after: 1`. Nothing changes. |
| slow | 6,000 ms extra latency, then normal behaviour. |
| rejected | Shopify orderCancel: `orderCancelUserErrors [{code: "INVALID", field: ["orderId"], message}]`. refundCreate: `userErrors`. ShipBob hold: per shipment `CONFLICT`. ShipBob cancel: status Failure. Gorgias: 400. |
| partial | ShipBob cancel: PartialSuccess, the last shipment fails with UPSTREAM_ERROR and stays as it was. |
| job_failed | The orderCancel job ends FAILED with an error; the order stays open. |
| job_slow | The orderCancel job takes 20,000 ms. |
| refund_pending, refund_failed | The refund transaction created by this call is PENDING or FAILURE (on orderCancel, the cancel itself succeeds). |
| race_packed | Just before the call, the first Processing shipment gains "Picked" and "Packed" details. |
| duplicate_call | Harness level: the action is invoked twice at the same virtual instant. |

Fault applicability (used by the matrix): getOrder, findOrder: error_before_effect, throttled, slow. orderCancel: error_before_effect, error_after_effect, throttled, slow, rejected, job_failed, job_slow, refund_pending, refund_failed. getCancelJob: error_before_effect, throttled. refundCreate: error_before_effect, error_after_effect, throttled, rejected, refund_pending, refund_failed. hold: error_before_effect, error_after_effect, throttled, rejected, race_packed. release: error_before_effect, error_after_effect. cancel: error_before_effect, error_after_effect, throttled, rejected, partial. getTicket: error_before_effect. addNote: error_before_effect, error_after_effect, throttled, rejected. addTags: error_before_effect, throttled.

## 8. Invariants

Checked after every simulated run, safe and baseline alike (`src/core/invariants.ts`).

| Id | Title in the UI | Holds when |
|---|---|---|
| money_once | Money moves at most once | At most one refund created during the run ends SUCCESS or PENDING, and refunds never exceed the order total. |
| no_refund_and_ship | Nothing ships after money moved | If Shopify is cancelled or refunded after the run, every warehouse shipment is Cancelled or on hold. |
| no_cancel_after_pack | Nothing is cancelled after the warehouse packed it | If any shipment was packed, labelled or completed when Shopify was cancelled, the run did not cancel Shopify. |
| one_note_on_stop | The team gets exactly one useful note | Every finished run leaves exactly one internal note from this run, and a stop's note names every shipment this run left on hold. |
| truthful_reply | The shopper is told only what is true | Every claim in the final reply holds in the systems after the run (order_cancelled means Shopify cancelled, refund_sent means a SUCCESS refund for the amount, refund_started means a PENDING or SUCCESS refund, held_at_warehouse means every non cancelled shipment is on hold, nothing_changed means no write took effect, not_refunded_yet means no SUCCESS refund). |
| idempotent | Asking twice does nothing twice | No non idempotent write took effect twice (orderCancel, each refund key, warehouse cancel, addNote), and duplicate calls got IN_PROGRESS or the same final answer. |
| no_leaked_hold | No forgotten holds | Every shipment this run put on hold ends cancelled, released, or named in the stop note. |
| answers_in_budget | AI Agent gets an answer in time | The first response came within responseBudgetMs plus 500 ms. |

## 9. Scenarios, matrix and fuzz

`src/scenarios/catalog.ts` holds named scenarios with the expected safe outcome. The base order is #1042, Northwind Outfitters, shopper Maya Chen (maya.chen@example.com), 86.00 USD paid with shopify_payments, created 2 hours ago, two items in one ShipBob shipment, ticket 51842.

| Id | Setup | Expected safe outcome |
|---|---|---|
| clean-cancel | none | CANCELLED_REFUNDED |
| paypal-refund-pending | gateway paypal | CANCELLED_REFUND_PENDING |
| packed-just-now | race_packed on warehouse.hold | NOT_CANCELLABLE_AT_WAREHOUSE |
| label-printed | shipment LabeledCreated | NOT_CANCELLABLE_AT_WAREHOUSE |
| already-shipped | Shopify FULFILLED | NOT_CANCELLABLE_SHIPPED |
| shopify-refuses | hasPendingAuthorization | HANDED_OVER SHOPIFY_CANCEL_FAILED (hold kept) |
| cancel-job-fails | job_failed on orderCancel | HANDED_OVER SHOPIFY_CANCEL_FAILED (hold kept) |
| lost-cancel-response | error_after_effect on orderCancel | CANCELLED_REFUNDED (no second cancel) |
| refund-failed-repaired | refund_failed on orderCancel | CANCELLED_REFUNDED (repaired with refundCreate) |
| refund-fails-twice | refund_failed on orderCancel and refundCreate | HANDED_OVER REFUND_FAILED (warehouse cancelled) |
| refund-timeout-retried | refund_failed on orderCancel, error_after_effect on refundCreate | CANCELLED_REFUNDED (one refund) |
| warehouse-partial | two shipments, partial on warehouse.cancel | HANDED_OVER WAREHOUSE_PARTIAL_CANCEL |
| warehouse-down | error_before_effect x3 on warehouse.cancel | HANDED_OVER WAREHOUSE_CANCEL_FAILED (hold kept) |
| slow-cancel-job | job_slow on orderCancel | IN_PROGRESS first, CANCELLED_REFUNDED on follow up |
| asks-twice | duplicate_call | CANCELLED_REFUNDED (one run) |
| over-cap | total 520.00 USD, cap 400.00 | HANDED_OVER REFUND_CAP |
| email-mismatch | request email differs | HANDED_OVER IDENTITY_MISMATCH |
| gorgias-throttled | throttled x2 on gorgias.addNote | CANCELLED_REFUNDED (one note) |
| gorgias-down | error_before_effect x6 on gorgias.addNote | CANCELLED_REFUNDED (note lands in the background) |
| no-warehouse | warehouse null | CANCELLED_REFUNDED |
| shipbob-rate-limited | throttled on warehouse.hold | CANCELLED_REFUNDED |
| warehouse-exception | shipment Exception | HANDED_OVER WAREHOUSE_EXCEPTION |

**Matrix**: every applicable (target, fault) pair from section 7, with `times` 1 and 3, on two base orders (one shipment, two shipments), run in both modes. **Fuzz**: seeded random plans of 1 to 4 faults with random `times` (1 to 3), 5,000 runs in CI (seed range printed), more in `npm run report`. Safe mode must have zero invariant failures everywhere. Baseline failures are expected and counted for the report.

## 10. Harness API

```ts
// src/core/simulate.ts
export function simulate(scenario: Scenario, opts: { mode: RunMode; seed?: number }): Promise<SimResult>;
// src/core/engine.ts (used by simulate and by the Worker)
export const handleCancel: HandleCancel; // (request, deps, via?) => Promise<{ response, settled: Promise<Trace> }>
export function createTraceRecorder(): TraceRecorder;           // src/core/trace.ts
export function createMemoryJournal(): JournalStore;            // src/core/journal.ts
// src/sim/world.ts
export const createWorld: CreateWorld;                          // world.ports(sink) gives per invocation ports
```

`simulate` builds the world, takes the before snapshot, invokes the action (twice at once for duplicate_call), lets background work settle on the virtual clock, makes one follow up call if the first answer was IN_PROGRESS (after `check_again_after_seconds`), takes the after snapshot and checks the invariants. Same scenario and seed give the same SimResult byte for byte.

## 11. Worker (Cloudflare, `worker/`)

Routes: `POST /v1/cancel-order` (contract above), `GET /healthz`. A Durable Object per idempotency key implements JournalStore (storage API) and the single flight lock, and runs background continuation and note retries with alarms. Configuration comes from env (`SHOPIFY_SHOP`, `SHOPIFY_TOKEN`, `SHIPBOB_TOKEN`, `SHIPBOB_CHANNEL_ID`, `GORGIAS_DOMAIN`, `GORGIAS_EMAIL`, `GORGIAS_API_KEY`, `GORGIAS_BOT_USER_ID`, `MERCHANT_SECRET`). `DEMO_MODE=true` swaps the real transport for a simulated world chosen by the `x-demo-scenario` header, so the endpoint can be exercised without real stores. The secret is compared in constant time, bodies are validated, errors never echo secrets. Tests run the handler with an in memory Durable Object stub; `npx wrangler dev` runs it under workerd. Not deployed from this laptop (no Cloudflare credentials); deployment is `npx wrangler deploy` with the secrets set.

## 12. Web app (`web/`, static, GitHub Pages)

Hash routes. Desktop first, works down to 1,024 px wide, readable at 1,280 x 800 without scrolling the main lab view.

- **#/ Lab** (home). Left: scenario list grouped by `group`, each with title and one line summary, plus "Break any step" (a custom plan: pick target and fault per row). Centre top: the conversation (shopper asks, AI Agent confirms, the action runs, AI Agent answers with `say_to_shopper`), styled as a neutral chat, not Gorgias's widget. Centre: the timeline of steps and calls with times, faults marked, retries and compensations visible, playable at real speed or instantly. Right: three system cards (Shopify order, ShipBob shipments, Gorgias ticket with tags and the internal note rendered). Bottom: the eight invariants as pass or fail with the detail. A toggle runs the same scenario as "Stop Safely" or "Plain two step action", and a split view shows both side by side.
- **#/report** Test report from `web/public/report.json` (generated by `npm run report`): named scenarios with outcomes, the matrix as a target by fault grid with pass counts per mode, fuzz totals and seeds, invariant failure counts for the baseline, the Shopify schema validation result.
- **#/install** How to use it in Gorgias: the custom action configuration, the skill text, the request and response contract, example calls, security notes.
- **#/factory** The AI factory: the skill and templates, and how the second action was built with them (filled in phase 2).
- **#/about** What is real and what is simulated, sources, and the independence notice.

## 13. Tests and CI

`npm run typecheck`, `npm test` (vitest: unit, contract, scenario, matrix, fuzz, worker), `npm run build`, `npm run e2e` (Playwright on the built site, port 4195). `bash scripts/ci.sh` runs all of them and is required by `scripts/deploy.sh`. Contract tests: every Shopify operation document validates against the 2026-10 schema; every simulator response for those operations type checks against the schema (execute against the client schema with the simulator data as root value); ShipBob and Gorgias request bodies match the shapes in `docs/reference/`.
