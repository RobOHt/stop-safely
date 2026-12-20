# Stop Safely

A cancel and refund action for AI support agents, built to plug into one HTTP request step of a Gorgias AI Agent custom action.

Live interactive lab: [https://roboht.github.io/stop-safely/](https://roboht.github.io/stop-safely/)

![Stop Safely side by side lab](docs/uat/02-split-refund-failed.png)

## What it solves

Cancelling an ecommerce order requires coordinating three independent systems: Shopify (order cancellation and payment refund), ShipBob (warehouse holds and shipment cancellation), and Gorgias (internal notes, tags, and the shopper reply).

When a plain two step custom action (HTTP request steps) runs top to bottom without holds, job polling, retries, or refund checks, ordinary API failures leave the systems split. Examples include a shipment getting packed mid request, a Shopify refund transaction failing after the order cancels, an HTTP timeout occurring after a mutation commits, or two concurrent requests running twice.

Stop Safely runs an 11 step journaled saga behind a single HTTP endpoint (`POST /v1/cancel-order`). Whatever breaks, eight invariants hold across every run:

1. Money moves at most once.
2. Nothing ships after money moved.
3. Nothing is cancelled after the warehouse packed it.
4. The team gets exactly one useful note naming every held shipment and exact next steps.
5. The shopper is told only what is true in the final system state.
6. Asking twice does nothing twice.
7. No forgotten holds remain after a stop.
8. AI Agent gets an answer within the response budget (`IN_PROGRESS` with background continuation when Shopify jobs run long).

## Architecture

- `src/core/`: 11 step saga engine, idempotency journal, shopper message builder, 5 section handover note renderer, 8 invariant checks, and deterministic `simulate()` harness.
- `src/actions/`: the Stop Safely cancel workflow and the comparison Plain two step action (a plain two step custom action using HTTP request steps, never presented as how Gorgias prebuilt actions work).
- `src/adapters/`: typed clients for Shopify Admin GraphQL 2026-10, ShipBob Orders API 2026-07, and Gorgias REST API over a swappable HTTP `Transport`.
- `src/sim/`: virtual clock, deterministic PRNG, fault injector, and wire level simulators of Shopify, ShipBob, and Gorgias.
- `src/scenarios/`: 22 named scenarios, 168 case target by fault matrix, and seeded fuzz generator.
- `worker/`: Cloudflare Worker entry point (`POST /v1/cancel-order`, `GET /healthz`) with one Durable Object (`OrderRunDO`) per order idempotency key for single flight locking, background continuation, and alarm recovery.
- `web/`: static React web lab that runs the real engine and adapters directly in the browser, plus the test report viewer (`#/report`), Gorgias setup guide (`#/install`), and project overview (`#/about`).

## Verified test results

Results recorded in `web/public/report.json` from `npm run report` and validated in CI:

| Suite | Runs | Stop Safely failures | Plain two step action failures |
|---|---:|---:|---:|
| Named scenarios | 22 | 0 | 15 |
| Target by fault matrix | 168 | 0 | 116 |
| Seeded fuzz (seeds 1 to 5000) | 5,000 | 0 | 3,078 |
| Shopify Admin GraphQL 2026-10 schema | 4 operations | 0 invalid (4/4 valid) | n/a |

In the 5,000 seeded fuzz runs, the Plain two step action failed `one_note_on_stop` 3,037 times, `truthful_reply` 901 times, `idempotent` 301 times, and `answers_in_budget` 21 times. Stop Safely passed all 8 invariants in all 5,000 runs.

## Local commands

```bash
npm run typecheck           # Typecheck engine, adapters, simulators, web, and tests
npx tsc --noEmit -p worker/tsconfig.json
npm test                    # Run all Vitest unit, contract, scenario, matrix, fuzz, and worker suites
npm run report              # Regenerate web/public/report.json
npm run dev                 # Start local web lab at http://localhost:5195
npm run build               # Build static web bundle into dist/
npm run preview             # Preview built site at http://localhost:4195
npm run e2e                 # Run Playwright end to end tests against the built site
bash scripts/ci.sh          # Run every check in sequence
```

See [docs/gorgias-setup.md](docs/gorgias-setup.md) for the exact Gorgias Custom Action HTTP step configuration, JSONPath output variables, AI Agent instructions, and Cloudflare Worker deployment steps.

## Independent project notice

Stop Safely is an independent project and is not affiliated with or endorsed by Gorgias, Shopify, or ShipBob. Those product names are used solely to identify the APIs that the adapters connect to. The demo store Northwind Outfitters, shopper Maya Chen, order #1042, and ticket #51842 are fictional.
