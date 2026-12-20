# Web progress log

Owner of `web/`, `e2e/`, `playwright.config.ts`, `docs/gorgias-setup.md`, `README.md`.

## Status

- 2026-12-20: Layer 4 READY. Static React web lab, Gorgias setup documentation, project README, and Playwright end to end suite are implemented and verified with `scripts/ci.sh`.

## Done

- `web/index.html`, `web/src/main.tsx`, `web/src/App.tsx`, `web/src/router.ts`, `web/src/format.ts`, `web/src/styles.css`:
  - Editorial neutral styling (paper `#f8f7f4`, white cards `#ffffff`, slate ink `#181c24`, muted secondary `#525a6a`, crisp 1px `#e2e4e9` borders, muted emerald/amber/crimson status tones) with tabular monospace typography, responsive down to 1,024px wide.
  - Hash routing (`#/`, `#/report`, `#/install`, `#/about`) with query parameter support (`#/?scenario=<id>&mode=split`) for deep links from the test report.
- `web/src/components/Header.tsx`: Compact top header with Stop Safely branding and primary navigation (`Lab`, `Test report`, `Gorgias setup`, `About`).
- `web/src/components/LabView.tsx`:
  - Compact toolbar with mode switcher (`Stop Safely`, `Plain two step action`, `Side by side`), playback toggle (`Instant` / `Play steps`), seed input (default `1`), and 6 quick pick pills (`Clean cancel`, `Shopify refuses`, `Refund fails then repairs`, `Packed mid request`, `Asks twice`, `Warehouse partial`).
  - Left sidebar with all 22 named scenarios grouped by `group` (`basics`, `warehouse`, `shopify`, `refund`, `gorgias`, `concurrency`, `policy`) plus the `Break any step` custom fault builder tab (`CustomFaultBuilder.tsx`).
  - Single mode three column layout (scenarios/builder, conversation + timeline, three live system cards) plus bottom 8 invariant grid (`InvariantsStrip.tsx`).
  - Side by side mode comparing Stop Safely and Plain two step action columns (shopper reply, Shopify/ShipBob/Gorgias cards with rendered internal notes, interactive wire timeline, and full 8 invariant comparison table).
- `web/src/components/ConversationCard.tsx`: Neutral shopper and AI Agent chat transcript showing `IN_PROGRESS` and follow up calls, final `say_to_shopper`, outcome badge, handover reason, and `safe_to_retry`.
- `web/src/components/TimelinePanel.tsx`: Ordered steps and HTTP calls with virtual timestamps (`+0.00s`), durations, fault tags, compensation and background markers, Play/Pause/Step/Reset playback controls, and expandable wire inspector (method, URL, GraphQL operationName, status, `effectApplied`, redacted Request/Response JSON).
- `web/src/components/SystemCards.tsx`: Live before and after state cards for Shopify (`#1042`, status, financial/fulfillment status, refunds), ShipBob (order status, shipments, `OnHold`, `statusDetails`, or `Not connected`), and Gorgias (tags added and rendered internal notes).
- `web/src/components/CustomFaultBuilder.tsx`: Interactive `Break any step` builder targeting `Action (duplicate_call)` or any `CallTarget` with applicable `FaultKind`, `times` (1 to 3), 1 vs 2 shipments, and payment gateway selector wired to `buildCustomScenario`.
- `web/src/components/ReportView.tsx`: Runtime fetch of `./report.json`, 4 summary metric cards (22 scenarios, 168 matrix runs, 5,000 fuzz runs seeds 1 to 5000, Shopify 2026-10 schema 4/4 valid), clickable named scenarios table jumping to `#/?scenario=<id>&mode=split`, target by fault matrix grid, fuzz invariant failure table, and schema validation table.
- `web/src/components/InstallView.tsx` and `docs/gorgias-setup.md`: Copy ready Gorgias Custom Action HTTP step setup, JSONPath output variables table, AI Agent results explanation prompt, sample responses, Cloudflare Worker deploy steps, and security notes.
- `web/src/components/AboutView.tsx`: Real vs simulated breakdown, saved API reference table, and independent project notice.
- `README.md`: Project overview with live demo link (`https://roboht.github.io/stop-safely/`), screenshot reference (`docs/uat/02-split-refund-failed.png`), architecture, verified test summary matching `web/public/report.json`, local commands, and independent project notice.
- `playwright.config.ts` and `e2e/app.spec.ts`: Playwright Chromium config on port 4195 respecting `E2E_NO_BUILD`, `E2E_REUSE_SERVER`, `E2E_PORT`, and Vite 8 `--bypass-lock`, with 7 end to end tests covering `#/`, scenario switching, baseline and side by side modes, wire call inspection, custom fault builder, `#/report` loading and navigation, `#/install`, and `#/about`.

## Decisions

- Imported `simulate`, `SCENARIOS`, `buildCustomScenario`, `APPLICABLE_FAULTS`, and `INVARIANT_TITLES` directly from `../../src/...` without modifying any core, adapter, simulator, scenario, or worker files.
- Used relative `./report.json` fetch in `ReportView.tsx` so the static bundle works identically on `http://localhost:4195/` and `https://roboht.github.io/stop-safely/`.
- Kept all UI and documentation copy strictly compliant with `AGENTS.md` (plain and specific, no em/en dashes or hyphen separators in prose, no exclamation marks, no emojis, no buzzwords; baseline always called "Plain two step action").

## Verification

- `npx --no-install tsc --noEmit -p tsconfig.json`: pass (exit 0)
- `npx --no-install tsc --noEmit -p worker/tsconfig.json`: pass (exit 0)
- `npm run build`: pass (exit 0; `dist/assets/index-*.js` 390.58 kB / 111.01 kB gzip)
- Git Bash `scripts/ci.sh`: pass (exit 0, total 28.1 s)
  - `typecheck`: pass (2.6 s)
  - `worker`: pass (1.8 s)
  - `vitest`: pass (7.8 s, 9 test files, 73 tests)
  - `build`: pass (1.4 s)
  - `e2e`: pass (13.2 s, 7 Playwright tests)

## Open questions

- None.
