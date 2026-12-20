# adapters agent log

Owner of `src/adapters/`, `src/sim/`, `src/contracts/`, `tests/adapters/`, `tests/sim/`, `tests/contracts/`.

## Status

- 2026-12-20: createWorld READY. All Layer 1 adapters, wire-level simulators, schema validation helper, and unit/contract tests are implemented and verified.

## Done

- `src/adapters/transport.ts`: Fetch-based `createFetchTransport` with timeout/network `TransportError` mapping, `redactHeaders`, `getHeader`, and `parseRetryAfterMs`.
- `src/adapters/shopify.ts`: `SHOPIFY_OPERATIONS` (`GetOrder`, `OrderCancel`, `GetCancelJob`, `RefundCreate` with `@idempotent(key: $idempotencyKey)`) and `createShopifyPort` with numeric/GID normalization, payment transaction context tracking for single-call refunds, and full `PortError` classification.
- `src/adapters/shipbob.ts`: `createShipBobPort` implementing ShipBob 2026-07 `findOrder`, `holdShipments`, `releaseShipments`, `cancelOrder` with `shipbob_channel_id` header and `x-retry-after` throttle parsing.
- `src/adapters/gorgias.ts`: `createGorgiasPort` implementing Basic auth (browser/Worker/Node safe), `addInternalNote`, `hasNote`, `addTags`, and `Retry-after` throttle parsing.
- `src/sim/prng.ts`, `src/sim/money.ts`, `src/sim/clock.ts`, `src/sim/faults.ts`: Deterministic Mulberry32 PRNG, exact integer-cent arithmetic, concurrent-safe `VirtualClock` with zero real waits, and per-target `FaultController`.
- `src/sim/shopify-sim.ts`, `src/sim/shipbob-sim.ts`, `src/sim/gorgias-sim.ts`, `src/sim/world.ts`: Full wire-level simulators matching Shopify 2026-10, ShipBob 2026-07, and Gorgias REST, supporting all SPEC section 7 faults, `@idempotent` key store, async cancel jobs on the virtual clock, per-invocation `ports(sink)`, and `snapshot()`.
- `src/contracts/shopify-schema.ts`: `loadShopifyClientSchema` and `validateShopifySchema` against `schemas/shopify-admin-2026-10.introspection.json`.
- Tests: `tests/contracts/shopify-schema.test.ts`, `tests/contracts/rest-shapes.test.ts`, `tests/adapters/adapters.test.ts`, `tests/sim/world.test.ts`.

## Next

- Ready for Layer 2 (core engine, actions, scenarios, invariants, simulate) and Worker/Web integration.

## Decisions

- `VirtualClock` uses `setImmediate` (Node), `MessageChannel` (browser), or a microtask drain fallback so concurrent sleepers and `Promise.race` budget timers resolve in exact virtual timestamp order without Windows 15ms `setTimeout` penalties.
- `createWorld` initializes virtual clock time to `order.createdAt + 2h` (or after `order.cancelledAt` if later) so all generated ISO timestamps (`cancelledAt`, `refund.createdAt`, Gorgias message timestamps) are deterministic and strictly after order creation.
- `createShopifyPort` caches the original `SALE`/`CAPTURE` transaction `id` and `gateway` per order seen during `getOrder` so `createRefund` attaches `parentId` and `gateway` in a single HTTP request.

## Open questions

(none)
