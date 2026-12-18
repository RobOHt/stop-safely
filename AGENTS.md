# Working in this repo (for coding agents and people)

Stop Safely is a cancel and refund action for AI support agents with wire level simulators of Shopify, ShipBob and Gorgias, a Cloudflare Worker endpoint and a static React lab. `docs/SPEC.md` is the source of truth for behaviour and screens, and `src/core/types.ts` is the code contract. Read both before changing anything.

## Layout and ownership

| Path | What | Owner during the parallel build |
|---|---|---|
| `src/core/` | engine, journal, outcomes and messages, note renderer, invariants, `simulate()` | core |
| `src/actions/` | the safe cancel definition and the plain two step baseline | core |
| `src/scenarios/` | named catalog, matrix generator, seeded fuzz | core |
| `src/adapters/` | Shopify GraphQL, ShipBob REST and Gorgias REST ports over a Transport, plus a fetch transport | adapters |
| `src/sim/` | virtual clock, simulators, fault injection, `createWorld` | adapters |
| `worker/` | Cloudflare Worker, Durable Object journal, wrangler config, its tests in `worker/test/` | worker |
| `web/`, `e2e/`, `playwright.config.ts` | the React app and its end to end tests | web |
| `tests/` | vitest suites, one folder per owner (`tests/core`, `tests/adapters`, `tests/sim`, `tests/contracts`) | per folder |
| `schemas/`, `docs/reference/` | Shopify introspection and saved API reference pages, refreshed by `npm run schemas` | read only |
| `docs/SPEC.md`, `src/core/types.ts`, `AGENTS.md`, `package.json`, `scripts/ci.sh`, `scripts/deploy.sh` | contracts and tooling | lead (ask through your progress log) |

## Rules

- **Types first.** Use the shapes in `src/core/types.ts`. If you must change one, make the smallest change, keep it compiling for everyone, and log it in `docs/agents/CHANGES.md` (date, file, what, why).
- **Stay in your paths.** Never edit, move or delete files another owner owns. Read them freely.
- **No installs.** Dependencies are pre-installed and pinned (react, vite, vitest, typescript, tsx, graphql, ajv, uuid, wrangler, @cloudflare/workers-types, @playwright/test). Do not run `npm install`, `npm ci` or `npx <new package>`, because parallel installs corrupt `node_modules`. If something is truly missing, write it in your progress log and work around it.
- **No network in tests.** Tests read `schemas/` and `docs/reference/`, never the internet. Simulations are deterministic for a given seed.
- **Virtual time.** Simulated runs never wait on real timers. Use the `Clock` you are given.
- **No secrets anywhere.** No tokens in code, fixtures or logs. Redact `Authorization` and `X-Shopify-Access-Token` in recorded calls.
- **Independent demo.** No Gorgias, Shopify or ShipBob logos, colours or look alike widgets. Name them only to say what plugs into what. The store is the fictional Northwind Outfitters.
- **Copy style for anything a person reads** (UI, notes, replies, README). Plain and specific. No em or en dashes and no hyphens used as separators, no exclamation marks, no emojis, no buzzwords. Prefer full sentences.
- **Done means tested.** `npx tsc --noEmit -p tsconfig.json` and your vitest suites pass before you hand back. Add tests with every behaviour.
- **Progress log.** Keep `docs/agents/<your name>.md` current (done, next, decisions, open questions) so work can resume after an interruption. Write to it at least every 30 minutes.
- **Git.** Do not commit, push, or change branches. The lead commits.
- **Ports and browsers.** Vite dev 5195, preview 4195 (web owner only). Other owners do not start servers on those ports and do not drive browsers.

## Commands

```
npx tsc --noEmit -p tsconfig.json   # typecheck (TypeScript 7)
npx vitest run tests/core           # one owner's suite
npm test                            # all vitest suites
npm run dev                         # http://localhost:5195
npm run build && npm run preview    # http://localhost:4195
npm run e2e                         # Playwright on the built site
npm run report                      # matrix and fuzz report to web/public/report.json
bash scripts/ci.sh                  # everything, used by deploy
```
