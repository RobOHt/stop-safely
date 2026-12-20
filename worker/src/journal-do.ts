import { createGorgiasPort } from '../../src/adapters/gorgias';
import { createShipBobPort } from '../../src/adapters/shipbob';
import { createShopifyPort } from '../../src/adapters/shopify';
import { createFetchTransport } from '../../src/adapters/transport';
import { handleCancel, normalizeLegacyOrderId } from '../../src/core/engine';
import { createTraceRecorder } from '../../src/core/trace';
import type {
  ActionResponse,
  CancelRequest,
  Clock,
  EngineDeps,
  IdSource,
  JournalStore,
  Ports,
  RunState,
  Scenario,
  SimWorld,
} from '../../src/core/types';
import { getScenarioById } from '../../src/scenarios/catalog';
import { createWorld } from '../../src/sim/world';
import { buildMerchantPolicy, isDemoMode, type Env } from './env';

const RUN_STORAGE_PREFIX = 'run:';
const PENDING_RECOVERY_KEY = 'pending_recovery';
const RECOVERY_ALARM_MS = 30_000;
const RECOVERY_RETRY_MS = 5_000;
const MAX_RECOVERY_RETRIES = 3;

export interface RunDispatchPayload {
  request: CancelRequest;
  idempotencyKey: string;
  shopDomain: string;
  demoScenarioId?: string;
  demoSeed?: number;
}

interface PendingRecovery {
  payload: RunDispatchPayload;
  scheduledAt: number;
  retryCount: number;
}

interface DemoWorldEntry {
  scenarioId: string;
  seed: number;
  world: SimWorld;
  ids: IdSource;
}

function cloneRunState(state: RunState): RunState {
  return JSON.parse(JSON.stringify(state)) as RunState;
}

function storageKeyFor(idempotencyKey: string): string {
  return `${RUN_STORAGE_PREFIX}${idempotencyKey}`;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * Wall-clock Clock implementation for live Worker runs.
 * Implements `schedule` so completed runs cancel their response-budget timer cleanly.
 */
export function createSystemClock(): Clock & { schedule(delayMs: number, fn: () => void): () => void } {
  return {
    now(): number {
      return Date.now();
    },
    sleep(ms: number): Promise<void> {
      const delay = Math.max(0, ms);
      return new Promise<void>((resolve) => {
        setTimeout(resolve, delay);
      });
    },
    schedule(delayMs: number, fn: () => void): () => void {
      const delay = Math.max(0, delayMs);
      const id = setTimeout(fn, delay);
      return () => clearTimeout(id);
    },
  };
}

function createRandomIds(): IdSource {
  return {
    runId(): string {
      return `run_${crypto.randomUUID()}`;
    },
  };
}

function createDeterministicDemoIds(seed: number): IdSource {
  let seq = 1;
  const seedTag = String(Math.abs(Math.trunc(seed))).padStart(4, '0');
  return {
    runId(): string {
      return `run_demo_${seedTag}_${seq++}`;
    },
  };
}

function adaptScenarioForRequest(scenario: Scenario, request: CancelRequest): Scenario {
  return {
    ...scenario,
    order: {
      ...scenario.order,
      legacyId: normalizeLegacyOrderId(request.order_id),
      total: { ...scenario.order.total },
      lineItems: scenario.order.lineItems.map((item) => ({ ...item, price: { ...item.price } })),
    },
    warehouse: scenario.warehouse
      ? {
          orderId: scenario.warehouse.orderId,
          shipments: scenario.warehouse.shipments.map((s) => ({
            ...s,
            statusDetails: [...s.statusDetails],
            skus: [...s.skus],
          })),
        }
      : null,
    ticket: {
      ...scenario.ticket,
      ticketId: request.ticket_id,
    },
    request: { ...request },
    faults: scenario.faults.map((f) => ({ ...f })),
    policy: scenario.policy ? { ...scenario.policy } : undefined,
  };
}

/**
 * Durable Object storage-backed JournalStore with per-key FIFO mutex locking
 * and ordered write serialization.
 */
export function createStorageJournal(storage: DurableObjectStorage): JournalStore {
  const lockChains = new Map<string, Promise<void>>();
  const writeChains = new Map<string, Promise<void>>();

  return {
    async get(key: string): Promise<RunState | null> {
      const pendingWrite = writeChains.get(key);
      if (pendingWrite) {
        await pendingWrite;
      }
      const stored = await storage.get<RunState>(storageKeyFor(key));
      return stored ? cloneRunState(stored) : null;
    },

    async put(state: RunState): Promise<void> {
      const key = state.idempotencyKey;
      const copy = cloneRunState(state);
      const prev = writeChains.get(key) ?? Promise.resolve();
      const next = prev
        .catch(() => undefined)
        .then(async () => {
          await storage.put(storageKeyFor(key), copy);
        });
      writeChains.set(key, next);
      try {
        await next;
      } finally {
        if (writeChains.get(key) === next) {
          writeChains.delete(key);
        }
      }
    },

    async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = lockChains.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = prev.then(() => gate);
      lockChains.set(key, tail);

      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (lockChains.get(key) === tail) {
          lockChains.delete(key);
        }
      }
    },
  };
}

/**
 * Per-order Durable Object implementing durable run journaling, single-flight coordination,
 * background continuation via `ctx.waitUntil`, and eviction recovery via `alarm()`.
 */
export class OrderRunDO implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  private readonly journal: JournalStore;
  private readonly activeTasks = new Map<string, Set<Promise<void>>>();
  private readonly demoWorlds = new Map<string, DemoWorldEntry>();

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    this.journal = createStorageJournal(ctx.storage);
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (request.method === 'POST' && url.pathname === '/run') {
        return await this.handleRun(request);
      }
      return jsonResponse(404, { error: 'not_found' });
    } catch {
      return jsonResponse(500, { error: 'internal_error' });
    }
  }

  async alarm(): Promise<void> {
    const pending = await this.ctx.storage.get<PendingRecovery>(PENDING_RECOVERY_KEY);
    if (!pending) {
      return;
    }

    const { payload } = pending;
    const key = payload.idempotencyKey;

    const inFlight = this.activeTasks.get(key);
    if (inFlight && inFlight.size > 0) {
      await this.ctx.storage.setAlarm(Date.now() + RECOVERY_ALARM_MS);
      return;
    }

    const current = await this.journal.get(key);
    if (current && current.status === 'done') {
      await this.ctx.storage.delete(PENDING_RECOVERY_KEY);
      return;
    }

    if (pending.retryCount >= MAX_RECOVERY_RETRIES) {
      await this.ctx.storage.delete(PENDING_RECOVERY_KEY);
      return;
    }

    // Clear the orphaned in-flight lock left by a previous isolate eviction while keeping
    // the attempt counter monotonic, then run a fresh verification/recovery attempt.
    await this.journal.withLock(key, async () => {
      const latest = await this.journal.get(key);
      if (latest && latest.status !== 'done') {
        const interruptedResponse: ActionResponse = {
          outcome: 'HANDED_OVER',
          handover_reason: 'STATE_UNKNOWN',
          say_to_shopper: '',
          order_name: latest.response?.order_name ?? null,
          shopify: { status: 'UNKNOWN' },
          refund: { status: 'NONE', amount: null, currency: null },
          warehouse: { status: 'NOT_CONNECTED' },
          safe_to_retry: true,
          check_again_after_seconds: null,
          run_id: latest.runId,
        };
        await this.journal.put({
          ...latest,
          status: 'done',
          response: interruptedResponse,
          updatedAt: Date.now(),
        });
      }
    });

    const nextPending: PendingRecovery = {
      ...pending,
      retryCount: pending.retryCount + 1,
      scheduledAt: Date.now(),
    };
    await this.ctx.storage.put(PENDING_RECOVERY_KEY, nextPending);

    try {
      const deps = this.buildEngineDeps(payload);
      const { settled } = await handleCancel(payload.request, deps, 'initial');
      await settled;

      const after = await this.journal.get(key);
      if (after && after.status === 'done') {
        await this.ctx.storage.delete(PENDING_RECOVERY_KEY);
      } else if (nextPending.retryCount < MAX_RECOVERY_RETRIES) {
        await this.ctx.storage.setAlarm(Date.now() + RECOVERY_RETRY_MS);
      } else {
        await this.ctx.storage.delete(PENDING_RECOVERY_KEY);
      }
    } catch {
      if (nextPending.retryCount < MAX_RECOVERY_RETRIES) {
        await this.ctx.storage.setAlarm(Date.now() + RECOVERY_RETRY_MS);
      } else {
        await this.ctx.storage.delete(PENDING_RECOVERY_KEY);
      }
    }
  }

  private async handleRun(request: Request): Promise<Response> {
    let payload: RunDispatchPayload;
    try {
      payload = (await request.json()) as RunDispatchPayload;
    } catch {
      return jsonResponse(400, { error: 'invalid_request' });
    }

    const deps = this.buildEngineDeps(payload);
    const { response, settled } = await handleCancel(payload.request, deps, 'initial');

    const key = payload.idempotencyKey;
    const latestAfterSync = await this.journal.get(key);
    const stillInProgress = latestAfterSync !== null && latestAfterSync.status !== 'done';

    if (stillInProgress) {
      const recovery: PendingRecovery = {
        payload,
        scheduledAt: Date.now(),
        retryCount: 0,
      };
      await this.ctx.storage.put(PENDING_RECOVERY_KEY, recovery);
      await this.ctx.storage.setAlarm(Date.now() + RECOVERY_ALARM_MS);
    }

    const taskSet = this.activeTasks.get(key) ?? new Set<Promise<void>>();
    this.activeTasks.set(key, taskSet);

    const settledTask = settled
      .then(async () => {
        const latest = await this.journal.get(key);
        if (latest && latest.status === 'done') {
          await this.ctx.storage.delete(PENDING_RECOVERY_KEY);
          await this.ctx.storage.deleteAlarm();
        }
      })
      .catch(async () => {
        const recovery: PendingRecovery = {
          payload,
          scheduledAt: Date.now(),
          retryCount: 0,
        };
        await this.ctx.storage.put(PENDING_RECOVERY_KEY, recovery);
        await this.ctx.storage.setAlarm(Date.now() + RECOVERY_RETRY_MS);
      })
      .finally(() => {
        taskSet.delete(settledTask);
        if (taskSet.size === 0) {
          this.activeTasks.delete(key);
        }
      });

    taskSet.add(settledTask);
    this.ctx.waitUntil(settledTask);

    return jsonResponse(200, response);
  }

  private buildEngineDeps(payload: RunDispatchPayload): EngineDeps {
    if (isDemoMode(this.env)) {
      const scenarioId = payload.demoScenarioId ?? 'clean-cancel';
      const scenario = getScenarioById(scenarioId);
      if (!scenario) {
        throw new Error('Unknown demo scenario.');
      }
      const seed = payload.demoSeed ?? 1;
      const entry = this.getOrCreateDemoWorld(payload.idempotencyKey, scenario, payload.request, seed);
      const recorder = createTraceRecorder();
      const ports = entry.world.ports((call) => recorder.call(call));
      return {
        ports,
        clock: entry.world.clock,
        journal: this.journal,
        policy: buildMerchantPolicy(this.env, scenario.policy),
        ids: entry.ids,
        recorder,
        shopDomain: payload.shopDomain,
      };
    }

    const ports = this.buildLivePorts(payload.shopDomain);
    return {
      ports,
      clock: createSystemClock(),
      journal: this.journal,
      policy: buildMerchantPolicy(this.env),
      ids: createRandomIds(),
      recorder: createTraceRecorder(),
      shopDomain: payload.shopDomain,
    };
  }

  private getOrCreateDemoWorld(
    idempotencyKey: string,
    scenario: Scenario,
    request: CancelRequest,
    seed: number,
  ): DemoWorldEntry {
    const existing = this.demoWorlds.get(idempotencyKey);
    if (existing && existing.scenarioId === scenario.id) {
      return existing;
    }

    const adapted = adaptScenarioForRequest(scenario, request);
    const world = createWorld({ scenario: adapted, seed });
    const entry: DemoWorldEntry = {
      scenarioId: scenario.id,
      seed,
      world,
      ids: createDeterministicDemoIds(seed),
    };
    this.demoWorlds.set(idempotencyKey, entry);
    return entry;
  }

  private buildLivePorts(shopDomain: string): Ports {
    const shopifyToken = this.env.SHOPIFY_TOKEN?.trim();
    const gorgiasDomain = this.env.GORGIAS_DOMAIN?.trim();
    const gorgiasEmail = this.env.GORGIAS_EMAIL?.trim();
    const gorgiasApiKey = this.env.GORGIAS_API_KEY?.trim();
    const botUserIdRaw = this.env.GORGIAS_BOT_USER_ID?.trim();
    const botUserId = botUserIdRaw ? Number(botUserIdRaw) : Number.NaN;

    if (
      !shopDomain ||
      !shopifyToken ||
      !gorgiasDomain ||
      !gorgiasEmail ||
      !gorgiasApiKey ||
      !Number.isInteger(botUserId) ||
      botUserId <= 0
    ) {
      throw new Error('Live mode credentials are incomplete.');
    }

    const transport = createFetchTransport({ timeoutMs: 10_000 });
    const shipbobToken = this.env.SHIPBOB_TOKEN?.trim();
    const shipbobChannelId = this.env.SHIPBOB_CHANNEL_ID?.trim() ?? '';

    return {
      shopify: createShopifyPort(
        {
          shopDomain,
          accessToken: shopifyToken,
        },
        transport,
      ),
      warehouse: shipbobToken
        ? createShipBobPort(
            {
              token: shipbobToken,
              channelId: shipbobChannelId,
            },
            transport,
          )
        : null,
      gorgias: createGorgiasPort(
        {
          domain: gorgiasDomain,
          email: gorgiasEmail,
          apiKey: gorgiasApiKey,
          botUserId,
        },
        transport,
      ),
    };
  }
}
