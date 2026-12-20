# core agent log

Owner of `src/core/` (excluding `types.ts`), `src/actions/`, `src/scenarios/`, `scripts/report.ts`, `tests/core/`.

## Status

- 2026-12-20: Layer 2 READY. Core engine, safe and baseline actions, 8 invariants, deterministic `simulate()` harness, 22 named scenarios, 168-case fault matrix, 5,000-seed fuzz suite, and `scripts/report.ts` (`web/public/report.json`) are implemented and verified.

## Done

- `src/core/journal.ts`: `createMemoryJournal()` with deep-cloned state snapshots and FIFO per-key async `withLock` mutex (browser, Worker, and Node safe).
- `src/core/trace.ts`: `createTraceRecorder()` attaching incoming `CallRecord` objects to the active step as `call` trace events.
- `src/core/messages.ts`: Structured shopper replies, factual claims, and Gorgias tags matching SPEC section 5 for every `OutcomeCode` and `HandoverReason`, plus `extractReplyClaims()` for both safe and baseline truthfulness checks.
- `src/core/note.ts`: Internal Gorgias note renderer (`bodyText` and `bodyHtml`) with the 5-section handover layout (Headline, Where things stand now, What to do next, Do not, What the action did) and concise 2-line success notes.
- `src/actions/safe-cancel.ts`: Full 11-step safe cancel saga with read/throttle retries, warehouse hold-first safety net and release compensation, read-before-retry after `unknown_effect`, Shopify async cancel job polling, refund verification and `@idempotent` repair refunds, warehouse cancel verification, and background Gorgias note retries with `hasNote` deduplication.
- `src/core/engine.ts`: `handleCancel`, `normalizeLegacyOrderId`, and `buildIdempotencyKey` with single-flight locking, immediate `IN_PROGRESS` or stored response handling for concurrent/follow-up calls, and response-budget enforcement (`policy.responseBudgetMs`) with background continuation until `settled`.
- `src/actions/baseline-cancel.ts`: Plain two-step custom action per SPEC section 6 (warehouse find/cancel then Shopify `orderCancel`, no holds, no retries, no job polling, no refund check, generic Gorgias failure note and `ai_failed_action` tag on error).
- `src/core/invariants.ts`: All 8 SPEC section 8 invariants (`money_once`, `no_refund_and_ship`, `no_cancel_after_pack`, `one_note_on_stop`, `truthful_reply`, `idempotent`, `no_leaked_hold`, `answers_in_budget`).
- `src/core/simulate.ts`: Deterministic `simulate(scenario, { mode, seed })` harness supporting `duplicate_call`, background settlement, `IN_PROGRESS` follow-up calls, and baseline async job draining.
- `src/scenarios/catalog.ts`, `src/scenarios/matrix.ts`, `src/scenarios/fuzz.ts`, `src/scenarios/index.ts`: All 22 named scenarios, `buildCustomScenario` helper, 168-case fault matrix (42 applicable `(target, fault)` pairs x `times` 1 and 3 x 1 and 2 shipments), and deterministic seeded fuzz generator.
- `scripts/report.ts`: Generates `web/public/report.json` across 22 named scenarios, 168 matrix cases, 5,000 fuzz seeds (`1..5000`) in both safe and baseline modes, plus Shopify 2026-10 schema validation.
- Tests: `tests/core/unit.test.ts` (7 tests), `tests/core/scenarios.test.ts` (30 tests), `tests/core/matrix.test.ts` (2 tests / 168 matrix cases), `tests/core/fuzz.test.ts` (1 test / 5,000 seeds).

## Verification

- `npx tsc --noEmit -p tsconfig.json`: PASS (exit 0)
- `npx vitest run`: PASS (8 test files, 59 tests passed in 7.00 s; 0 safe failures across 22 scenarios, 168 matrix cases, and 5,000 fuzz runs)
- `npm run report`: PASS (exit 0 in 5.99 s, wrote `web/public/report.json`)
  - Named scenarios (22): safe failures 0/22, baseline failures 15/22
  - Matrix (168): safe failures 0/168, baseline failures 116/168
  - Fuzz (1..5000): safe failures 0/5000, baseline failures 3078/5000 (`one_note_on_stop`: 3037, `truthful_reply`: 901, `idempotent`: 301, `answers_in_budget`: 21)
  - Shopify schema (2026-10): 4/4 operations valid

## Decisions

- `src/core/types.ts` and all `src/sim/` files were left completely untouched.
- `handleCancel` holds `journal.withLock` only for checking/claiming/updating `RunState` (never across network I/O), so concurrent `duplicate_call` requests immediately receive `IN_PROGRESS` without waiting on the active run.
- When `clock` exposes `VirtualClock.schedule`, the response budget timer is scheduled and cleanly cancelled on early completion so 5,000 sequential fuzz runs leave zero pending timers while preserving exact millisecond budget cutoffs; plain `Clock` implementations (such as the Worker) fall back to `clock.sleep`.
- `via === 'follow_up'` always returns the finished stored response (even if `safe_to_retry` is true) so polling after an `IN_PROGRESS` response reports that run's result rather than launching a second attempt; a fresh `initial` call still retries when `safe_to_retry` is true.
- Matrix cases targeting conditional steps (`shopify.refundCreate`, `warehouse.release`, `gorgias.getTicket`) include their prerequisite trigger fault so all 168 matrix cases actively exercise the target fault path.

## Open questions

(none)
