# Worker progress log

## Done

- Created `worker/tsconfig.json` targeting `@cloudflare/workers-types` with strict compiler settings covering `worker/src/**/*.ts`, `worker/test/**/*.ts`, and imported shared modules from `src/` (excluding `src/contracts/**`).
- Created `worker/wrangler.toml` with `name = "stop-safely"`, `main = "src/index.ts"`, `compatibility_date = "2026-12-01"`, Durable Object binding `ORDER_RUNS` -> `OrderRunDO`, migration `v1` with `new_sqlite_classes = ["OrderRunDO"]`, and non-secret `[vars]` (`DEMO_MODE = "true"`, `SHOPIFY_SHOP = "northwind.myshopify.com"`).
- Created `worker/src/env.ts` defining `Env` matching `docs/SPEC.md` section 11 plus optional merchant policy overrides (`STORE_NAME`, `REFUND_CAP_AMOUNT`, `REFUND_CAP_CURRENCY`, `RESPONSE_BUDGET_MS`, `RESTOCK`, `NOTIFY_CUSTOMER`, `KEEP_HOLD_WHEN_SHOPIFY_REFUSES`, `PENDING_REFUND_WORDING`) and `isDemoMode` / `buildMerchantPolicy` helpers.
- Created `worker/src/auth.ts` with UTF-8 byte XOR `constantTimeEqual`, `verifyBearerAuth`, and strict `validateCancelRequest` (no secret echoing).
- Created `worker/src/journal-do.ts` exporting `createStorageJournal`, `createSystemClock`, and `OrderRunDO`:
  - Implements `JournalStore` over `DurableObjectStorage` with per-key FIFO async mutex locking and ordered write serialization.
  - Handles `POST /run` forwarded from the Worker entry point, running `handleCancel` over either a persisted per-DO `SimWorld` in demo mode or real fetch-backed Shopify/ShipBob/Gorgias ports in live mode.
  - Registers background settlement via `ctx.waitUntil` and schedules/clears DO `alarm()` recovery if a Durable Object isolate is evicted mid-flight.
- Created `worker/src/index.ts` exporting default `{ fetch }` and named `OrderRunDO`:
  - `GET /healthz` returning `{ ok: true, service: "stop-safely", demoMode }`.
  - `POST /v1/cancel-order` checking constant-time Bearer auth (401), validating JSON and `CancelRequest` (400), validating `x-demo-scenario` in demo mode (400 on unknown scenario), routing by `buildIdempotencyKey(shopDomain, order_id)` to `OrderRunDO`, returning HTTP 200 `ActionResponse` for business outcomes, and catching internal errors cleanly with HTTP 500 `{ error: "internal_error" }` without echoing secrets.
- Created `worker/test/worker.test.ts` with an in-memory Durable Object namespace and storage stub covering 14 tests: `constantTimeEqual`, `verifyBearerAuth`, `validateCancelRequest`, `createStorageJournal`, `GET /healthz`, 401 auth failures without secret leakage, 400 validation errors, demo scenarios (`clean-cancel`, `refund-failed-repaired`, `shopify-refuses`, `over-cap`), sequential and concurrent (`asks-twice`) duplicate calls, `slow-cancel-job` background continuation and follow-up, `alarm()` eviction recovery, and live-mode internal error redaction.

## Decisions

- Implemented `OrderRunDO` against `@cloudflare/workers-types`'s `DurableObject` interface without importing `cloudflare:workers`, so it runs identically in Cloudflare `workerd`, typechecks strictly against `@cloudflare/workers-types`, and runs directly under Vitest in Node with zero bundler shims.
- In demo mode, `OrderRunDO` adapts the cloned scenario's `order.legacyId` and `ticket.ticketId` to match the incoming request's `order_id` and `ticket_id` while caching the `SimWorld` per DO instance, allowing demo calls for arbitrary order IDs and preserving world state across duplicate and follow-up calls.
- Added `schedule(delayMs, fn)` to `createSystemClock()` so completed live runs cancel their response-budget timer immediately with `clearTimeout`.

## Verification

- `npx --no-install tsc --noEmit -p worker/tsconfig.json`: passed (exit 0).
- `npx --no-install tsc --noEmit -p tsconfig.json`: passed (exit 0).
- `npx --no-install vitest run worker/test`: passed (1 file, 14 tests passed).
- `npx --no-install wrangler deploy --dry-run --config worker/wrangler.toml --outdir .cache/worker-bundle`: passed (exit 0, Total Upload 190.85 KiB / gzip 38.50 KiB).

## Open questions

- None.
