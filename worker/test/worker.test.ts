import { describe, expect, it } from 'vitest';
import { buildIdempotencyKey } from '../../src/core/engine';
import type { ActionResponse, CancelRequest, RunState } from '../../src/core/types';
import { constantTimeEqual, validateCancelRequest, verifyBearerAuth } from '../src/auth';
import type { Env } from '../src/env';
import worker, { OrderRunDO } from '../src/index';
import { createStorageJournal } from '../src/journal-do';

const TEST_SECRET = 'super-secret-merchant-token-98765';

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

class MemoryDurableObjectStorage {
  private readonly data = new Map<string, unknown>();
  private alarmAt: number | null = null;

  async get<T = unknown>(keyOrKeys: string | string[]): Promise<T | Map<string, T> | undefined> {
    if (Array.isArray(keyOrKeys)) {
      const result = new Map<string, T>();
      for (const key of keyOrKeys) {
        if (this.data.has(key)) {
          result.set(key, cloneValue(this.data.get(key) as T));
        }
      }
      return result;
    }
    if (!this.data.has(keyOrKeys)) {
      return undefined;
    }
    return cloneValue(this.data.get(keyOrKeys) as T);
  }

  async put<T>(keyOrEntries: string | Record<string, T>, value?: T): Promise<void> {
    if (typeof keyOrEntries === 'string') {
      this.data.set(keyOrEntries, cloneValue(value));
      return;
    }
    for (const [k, v] of Object.entries(keyOrEntries)) {
      this.data.set(k, cloneValue(v));
    }
  }

  async delete(keyOrKeys: string | string[]): Promise<boolean | number> {
    if (Array.isArray(keyOrKeys)) {
      let deleted = 0;
      for (const key of keyOrKeys) {
        if (this.data.delete(key)) deleted++;
      }
      return deleted;
    }
    return this.data.delete(keyOrKeys);
  }

  async deleteAll(): Promise<void> {
    this.data.clear();
    this.alarmAt = null;
  }

  async list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    const prefix = options?.prefix ?? '';
    for (const [k, v] of this.data.entries()) {
      if (k.startsWith(prefix)) {
        out.set(k, cloneValue(v as T));
      }
    }
    return out;
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }

  async setAlarm(scheduledTime: number | Date): Promise<void> {
    this.alarmAt = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
  }

  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }

  asDurableObjectStorage(): DurableObjectStorage {
    return this as unknown as DurableObjectStorage;
  }
}

interface ManagedDOInstance {
  id: string;
  storage: MemoryDurableObjectStorage;
  pendingWaitUntil: Promise<unknown>[];
  instance: OrderRunDO;
}

function createWorkerHarness(envOverrides: Partial<Env> = {}) {
  const instances = new Map<string, ManagedDOInstance>();
  const workerWaitUntil: Promise<unknown>[] = [];

  const getOrCreateInstance = (idStr: string, env: Env): ManagedDOInstance => {
    const existing = instances.get(idStr);
    if (existing) return existing;

    const storage = new MemoryDurableObjectStorage();
    const pendingWaitUntil: Promise<unknown>[] = [];
    const state = {
      id: {
        toString: () => idStr,
        equals: (other: DurableObjectId) => other.toString() === idStr,
        name: idStr,
      },
      storage: storage.asDurableObjectStorage(),
      waitUntil(promise: Promise<unknown>): void {
        pendingWaitUntil.push(promise);
      },
      blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
        return cb();
      },
    } as unknown as DurableObjectState;

    const instance = new OrderRunDO(state, env);
    const managed: ManagedDOInstance = { id: idStr, storage, pendingWaitUntil, instance };
    instances.set(idStr, managed);
    return managed;
  };

  let env!: Env;

  const namespace = {
    idFromName(name: string): DurableObjectId {
      return {
        toString: () => name,
        equals: (other: DurableObjectId) => other.toString() === name,
        name,
      } as DurableObjectId;
    },
    idFromString(id: string): DurableObjectId {
      return {
        toString: () => id,
        equals: (other: DurableObjectId) => other.toString() === id,
      } as DurableObjectId;
    },
    newUniqueId(): DurableObjectId {
      const id = `unique_${Math.random().toString(36).slice(2)}`;
      return {
        toString: () => id,
        equals: (other: DurableObjectId) => other.toString() === id,
      } as DurableObjectId;
    },
    get(id: DurableObjectId): DurableObjectStub {
      const managed = getOrCreateInstance(id.toString(), env);
      return {
        id,
        name: id.name,
        async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
          const req = input instanceof Request ? input : new Request(input, init);
          return managed.instance.fetch(req);
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;

  env = {
    ORDER_RUNS: namespace,
    DEMO_MODE: 'true',
    SHOPIFY_SHOP: 'northwind.myshopify.com',
    MERCHANT_SECRET: TEST_SECRET,
    ...envOverrides,
  };

  const ctx = {
    waitUntil(promise: Promise<unknown>): void {
      workerWaitUntil.push(promise);
    },
    passThroughOnException(): void {
      // no-op in tests
    },
    props: {},
  } as unknown as ExecutionContext;

  async function call(request: Request): Promise<Response> {
    if (!worker.fetch) {
      throw new Error('Worker fetch handler is missing.');
    }
    return worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, env, ctx);
  }

  async function flushBackground(): Promise<void> {
    for (let round = 0; round < 5; round++) {
      const promises: Promise<unknown>[] = [...workerWaitUntil];
      workerWaitUntil.length = 0;
      for (const managed of instances.values()) {
        if (managed.pendingWaitUntil.length > 0) {
          promises.push(...managed.pendingWaitUntil);
          managed.pendingWaitUntil.length = 0;
        }
      }
      if (promises.length === 0) break;
      await Promise.allSettled(promises);
    }
  }

  function getManagedDO(idempotencyKey: string): ManagedDOInstance | undefined {
    return instances.get(idempotencyKey);
  }

  function simulateEviction(idempotencyKey: string): ManagedDOInstance {
    const existing = instances.get(idempotencyKey);
    if (!existing) {
      throw new Error(`No DO instance found for ${idempotencyKey}`);
    }
    const pendingWaitUntil: Promise<unknown>[] = [];
    const state = {
      id: {
        toString: () => idempotencyKey,
        equals: (other: DurableObjectId) => other.toString() === idempotencyKey,
        name: idempotencyKey,
      },
      storage: existing.storage.asDurableObjectStorage(),
      waitUntil(promise: Promise<unknown>): void {
        pendingWaitUntil.push(promise);
      },
      blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
        return cb();
      },
    } as unknown as DurableObjectState;

    const freshInstance = new OrderRunDO(state, env);
    const replaced: ManagedDOInstance = {
      id: idempotencyKey,
      storage: existing.storage,
      pendingWaitUntil,
      instance: freshInstance,
    };
    instances.set(idempotencyKey, replaced);
    return replaced;
  }

  return { env, ctx, call, flushBackground, getManagedDO, simulateEviction };
}

function makeCancelBody(overrides: Partial<CancelRequest> = {}): CancelRequest {
  return {
    ticket_id: 51842,
    order_id: '5123456789',
    customer_email: 'maya.chen@example.com',
    reason: 'CUSTOMER',
    shopper_confirmed: true,
    ...overrides,
  };
}

function makeCancelRequest(opts: {
  body?: unknown;
  rawBody?: string;
  auth?: string | null;
  scenario?: string;
  seed?: string;
} = {}): Request {
  const headers = new Headers();
  headers.set('Content-Type', 'application/json');
  if (opts.auth !== null) {
    headers.set('Authorization', opts.auth ?? `Bearer ${TEST_SECRET}`);
  }
  if (opts.scenario !== undefined) {
    headers.set('x-demo-scenario', opts.scenario);
  }
  if (opts.seed !== undefined) {
    headers.set('x-demo-seed', opts.seed);
  }

  const body = opts.rawBody !== undefined ? opts.rawBody : JSON.stringify(opts.body ?? makeCancelBody());
  return new Request('https://stop-safely.example/v1/cancel-order', {
    method: 'POST',
    headers,
    body,
  });
}

describe('constantTimeEqual and auth helpers', () => {
  it('compares identical and different strings accurately', () => {
    expect(constantTimeEqual('abc123', 'abc123')).toBe(true);
    expect(constantTimeEqual('', '')).toBe(true);
    expect(constantTimeEqual('héllo-世界', 'héllo-世界')).toBe(true);
    expect(constantTimeEqual('abc123', 'abc124')).toBe(false);
    expect(constantTimeEqual('abc123', 'abc1234')).toBe(false);
    expect(constantTimeEqual('abc', '')).toBe(false);
    expect(constantTimeEqual('', 'abc')).toBe(false);
    expect(constantTimeEqual('héllo-世界', 'héllo-世')).toBe(false);
  });

  it('verifies Bearer authorization headers strictly', () => {
    expect(verifyBearerAuth(`Bearer ${TEST_SECRET}`, TEST_SECRET)).toBe(true);
    expect(verifyBearerAuth(`bearer ${TEST_SECRET}`, TEST_SECRET)).toBe(true);
    expect(verifyBearerAuth(`Bearer wrong`, TEST_SECRET)).toBe(false);
    expect(verifyBearerAuth(`Basic ${TEST_SECRET}`, TEST_SECRET)).toBe(false);
    expect(verifyBearerAuth(null, TEST_SECRET)).toBe(false);
    expect(verifyBearerAuth(`Bearer ${TEST_SECRET}`, '')).toBe(false);
    expect(verifyBearerAuth(`Bearer ${TEST_SECRET}`, undefined)).toBe(false);
  });

  it('validates CancelRequest payloads cleanly', () => {
    const valid = validateCancelRequest(makeCancelBody());
    expect(valid.ok).toBe(true);

    const invalid = validateCancelRequest({
      ticket_id: -5,
      order_id: '   ',
      customer_email: 'not-an-email',
      reason: 'UNKNOWN_REASON',
      shopper_confirmed: 'yes',
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.details.length).toBeGreaterThanOrEqual(5);
    }
  });
});

describe('createStorageJournal', () => {
  it('round-trips RunState cleanly and isolates stored copies', async () => {
    const storage = new MemoryDurableObjectStorage();
    const journal = createStorageJournal(storage.asDurableObjectStorage());
    const key = 'cancel:northwind.myshopify.com:5123456789';

    expect(await journal.get(key)).toBeNull();

    const state: RunState = {
      runId: 'run_test_1',
      idempotencyKey: key,
      attempt: 1,
      status: 'running',
      steps: { confirm: { confirmed: true } },
      response: null,
      updatedAt: 1700000000000,
    };

    await journal.put(state);
    state.status = 'done';
    state.steps.confirm = { confirmed: false };

    const loaded = await journal.get(key);
    expect(loaded).not.toBeNull();
    expect(loaded!.runId).toBe('run_test_1');
    expect(loaded!.status).toBe('running');
    expect(loaded!.steps).toEqual({ confirm: { confirmed: true } });

    const doneState: RunState = {
      ...loaded!,
      status: 'done',
      updatedAt: 1700000001000,
      response: {
        outcome: 'CANCELLED_REFUNDED',
        handover_reason: null,
        say_to_shopper: 'Your order #1042 is cancelled.',
        order_name: '#1042',
        shopify: { status: 'CANCELLED' },
        refund: { status: 'SUCCESS', amount: '86.00', currency: 'USD' },
        warehouse: { status: 'CANCELLED' },
        safe_to_retry: false,
        check_again_after_seconds: null,
        run_id: 'run_test_1',
      },
    };
    await journal.put(doneState);

    const reloaded = await journal.get(key);
    expect(reloaded).toEqual(doneState);
  });

  it('serializes concurrent withLock operations for the same key', async () => {
    const storage = new MemoryDurableObjectStorage();
    const journal = createStorageJournal(storage.asDurableObjectStorage());
    const key = 'cancel:northwind.myshopify.com:777';
    const order: string[] = [];

    await Promise.all([
      journal.withLock(key, async () => {
        order.push('first-start');
        await new Promise((r) => setTimeout(r, 15));
        order.push('first-end');
      }),
      journal.withLock(key, async () => {
        order.push('second-start');
        order.push('second-end');
      }),
    ]);

    expect(order).toEqual(['first-start', 'first-end', 'second-start', 'second-end']);
  });
});

describe('Cloudflare Worker endpoints', () => {
  it('GET /healthz returns 200 with service status and demoMode flag', async () => {
    const harness = createWorkerHarness({ DEMO_MODE: 'true' });
    const res = await harness.call(new Request('https://stop-safely.example/healthz', { method: 'GET' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      service: 'stop-safely',
      demoMode: true,
    });

    const liveHarness = createWorkerHarness({ DEMO_MODE: 'false' });
    const liveRes = await liveHarness.call(new Request('https://stop-safely.example/healthz', { method: 'GET' }));
    expect(liveRes.status).toBe(200);
    expect(await liveRes.json()).toEqual({
      ok: true,
      service: 'stop-safely',
      demoMode: false,
    });
  });

  it('POST /v1/cancel-order returns 401 for missing or wrong Bearer secret without echoing secret', async () => {
    const harness = createWorkerHarness();

    const missingRes = await harness.call(makeCancelRequest({ auth: null }));
    expect(missingRes.status).toBe(401);
    const missingText = await missingRes.text();
    expect(JSON.parse(missingText)).toEqual({ error: 'unauthorized' });
    expect(missingText).not.toContain(TEST_SECRET);

    const wrongSecret = 'wrong-secret-attempt-xyz';
    const wrongRes = await harness.call(makeCancelRequest({ auth: `Bearer ${wrongSecret}` }));
    expect(wrongRes.status).toBe(401);
    const wrongText = await wrongRes.text();
    expect(JSON.parse(wrongText)).toEqual({ error: 'unauthorized' });
    expect(wrongText).not.toContain(TEST_SECRET);
    expect(wrongText).not.toContain(wrongSecret);
  });

  it('POST /v1/cancel-order returns 400 for malformed JSON, invalid fields, or unknown scenario', async () => {
    const harness = createWorkerHarness();

    const malformedRes = await harness.call(makeCancelRequest({ rawBody: '{not-valid-json' }));
    expect(malformedRes.status).toBe(400);
    const malformedJson = (await malformedRes.json()) as { error: string; details: string[] };
    expect(malformedJson.error).toBe('invalid_request');
    expect(malformedJson.details.length).toBeGreaterThan(0);

    const missingFieldsRes = await harness.call(makeCancelRequest({ body: { ticket_id: 51842 } }));
    expect(missingFieldsRes.status).toBe(400);
    const missingFieldsJson = (await missingFieldsRes.json()) as { error: string; details: string[] };
    expect(missingFieldsJson.error).toBe('invalid_request');
    expect(missingFieldsJson.details.length).toBeGreaterThanOrEqual(4);

    const invalidReasonRes = await harness.call(
      makeCancelRequest({ body: { ...makeCancelBody(), reason: 'BOGUS' } }),
    );
    expect(invalidReasonRes.status).toBe(400);

    const unknownScenarioRes = await harness.call(
      makeCancelRequest({ scenario: 'does-not-exist' }),
    );
    expect(unknownScenarioRes.status).toBe(400);
    const unknownScenarioJson = (await unknownScenarioRes.json()) as { error: string; details: string[] };
    expect(unknownScenarioJson.error).toBe('invalid_request');
  });

  it('POST /v1/cancel-order in DEMO_MODE=true handles key scenarios accurately', async () => {
    const cases: Array<{
      scenario: string;
      orderId: string;
      expectedOutcome: ActionResponse['outcome'];
      expectedReason: ActionResponse['handover_reason'];
    }> = [
      {
        scenario: 'clean-cancel',
        orderId: '5123456701',
        expectedOutcome: 'CANCELLED_REFUNDED',
        expectedReason: null,
      },
      {
        scenario: 'refund-failed-repaired',
        orderId: '5123456702',
        expectedOutcome: 'CANCELLED_REFUNDED',
        expectedReason: null,
      },
      {
        scenario: 'shopify-refuses',
        orderId: '5123456703',
        expectedOutcome: 'HANDED_OVER',
        expectedReason: 'SHOPIFY_CANCEL_FAILED',
      },
      {
        scenario: 'over-cap',
        orderId: '5123456704',
        expectedOutcome: 'HANDED_OVER',
        expectedReason: 'REFUND_CAP',
      },
    ];

    const harness = createWorkerHarness();

    for (const testCase of cases) {
      const res = await harness.call(
        makeCancelRequest({
          scenario: testCase.scenario,
          body: makeCancelBody({ order_id: testCase.orderId }),
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as ActionResponse;
      expect(body.outcome).toBe(testCase.expectedOutcome);
      expect(body.handover_reason).toBe(testCase.expectedReason);
      expect(body.run_id).toBeTruthy();
      expect(body.say_to_shopper.length).toBeGreaterThan(0);
    }

    await harness.flushBackground();
  });

  it('duplicate call to the same order returns stored response without re-running external mutations', async () => {
    const harness = createWorkerHarness();
    const orderId = '5123456789';

    const firstRes = await harness.call(
      makeCancelRequest({
        scenario: 'clean-cancel',
        body: makeCancelBody({ order_id: orderId }),
      }),
    );
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as ActionResponse;
    expect(firstBody.outcome).toBe('CANCELLED_REFUNDED');
    await harness.flushBackground();

    const key = buildIdempotencyKey('northwind.myshopify.com', orderId);
    const managed = harness.getManagedDO(key)!;
    const storedAfterFirst = await createStorageJournal(managed.storage.asDurableObjectStorage()).get(key);
    expect(storedAfterFirst?.attempt).toBe(1);

    const secondRes = await harness.call(
      makeCancelRequest({
        scenario: 'clean-cancel',
        body: makeCancelBody({ order_id: orderId }),
      }),
    );
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as ActionResponse;
    expect(secondBody).toEqual(firstBody);

    const storedAfterSecond = await createStorageJournal(managed.storage.asDurableObjectStorage()).get(key);
    expect(storedAfterSecond?.attempt).toBe(1);
    expect(storedAfterSecond?.runId).toBe(firstBody.run_id);
  });

  it('concurrent duplicate calls on asks-twice execute only once and answer IN_PROGRESS to the duplicate', async () => {
    const harness = createWorkerHarness();
    const orderId = '5123456755';

    const [res1, res2] = await Promise.all([
      harness.call(
        makeCancelRequest({
          scenario: 'asks-twice',
          body: makeCancelBody({ order_id: orderId }),
        }),
      ),
      harness.call(
        makeCancelRequest({
          scenario: 'asks-twice',
          body: makeCancelBody({ order_id: orderId }),
        }),
      ),
    ]);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    const body1 = (await res1.json()) as ActionResponse;
    const body2 = (await res2.json()) as ActionResponse;
    await harness.flushBackground();

    const outcomes = [body1.outcome, body2.outcome].sort();
    expect(outcomes).toEqual(['CANCELLED_REFUNDED', 'IN_PROGRESS']);
    expect(body1.run_id).toBe(body2.run_id);

    const key = buildIdempotencyKey('northwind.myshopify.com', orderId);
    const managed = harness.getManagedDO(key)!;
    const stored = await createStorageJournal(managed.storage.asDurableObjectStorage()).get(key);
    expect(stored?.attempt).toBe(1);
    expect(stored?.status).toBe('done');
  });

  it('slow-cancel-job returns IN_PROGRESS first, settles in background, and returns CANCELLED_REFUNDED on follow-up', async () => {
    const harness = createWorkerHarness();
    const orderId = '5123456790';

    const firstRes = await harness.call(
      makeCancelRequest({
        scenario: 'slow-cancel-job',
        body: makeCancelBody({ order_id: orderId }),
      }),
    );
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as ActionResponse;
    expect(firstBody.outcome).toBe('IN_PROGRESS');
    expect(firstBody.check_again_after_seconds).toBe(30);

    // Let ctx.waitUntil background continuation settle.
    await harness.flushBackground();

    const followUpRes = await harness.call(
      makeCancelRequest({
        scenario: 'slow-cancel-job',
        body: makeCancelBody({ order_id: orderId }),
      }),
    );
    expect(followUpRes.status).toBe(200);
    const followUpBody = (await followUpRes.json()) as ActionResponse;
    expect(followUpBody.outcome).toBe('CANCELLED_REFUNDED');
    expect(followUpBody.run_id).toBe(firstBody.run_id);
    expect(followUpBody.shopify.status).toBe('CANCELLED');
    expect(followUpBody.refund.status).toBe('SUCCESS');
    expect(followUpBody.warehouse.status).toBe('CANCELLED');
  });

  it('alarm() recovers an evicted Durable Object whose persisted run was interrupted mid-flight', async () => {
    const harness = createWorkerHarness();
    const orderId = '5123456791';
    const key = buildIdempotencyKey('northwind.myshopify.com', orderId);

    // Seed an initial DO via a harmless call on a different state or directly set persisted mid-flight state.
    const stub = harness.env.ORDER_RUNS.get(harness.env.ORDER_RUNS.idFromName(key));
    expect(stub).toBeDefined();

    const managed = harness.getManagedDO(key)!;
    const journal = createStorageJournal(managed.storage.asDurableObjectStorage());
    await journal.put({
      runId: 'run_evicted_1',
      idempotencyKey: key,
      attempt: 1,
      status: 'background',
      steps: { confirm: { confirmed: true } },
      response: null,
      updatedAt: Date.now() - 10_000,
    });
    await managed.storage.put('pending_recovery', {
      payload: {
        request: makeCancelBody({ order_id: orderId }),
        idempotencyKey: key,
        shopDomain: 'northwind.myshopify.com',
        demoScenarioId: 'clean-cancel',
        demoSeed: 1,
      },
      scheduledAt: Date.now() - 10_000,
      retryCount: 0,
    });

    // Simulate Durable Object eviction and alarm wake-up on a fresh isolate.
    const recoveredDO = harness.simulateEviction(key);
    await recoveredDO.instance.alarm();

    const finalState = await journal.get(key);
    expect(finalState?.status).toBe('done');
    expect(finalState?.response?.outcome).toBe('CANCELLED_REFUNDED');
    expect(finalState?.attempt).toBe(2);

    const followUpRes = await harness.call(
      makeCancelRequest({
        scenario: 'clean-cancel',
        body: makeCancelBody({ order_id: orderId }),
      }),
    );
    expect(followUpRes.status).toBe(200);
    const followUpBody = (await followUpRes.json()) as ActionResponse;
    expect(followUpBody.outcome).toBe('CANCELLED_REFUNDED');
  });

  it('never leaks secrets on unexpected internal errors in live mode', async () => {
    const shopifyToken = 'shpat_live_secret_token_never_echo';
    const harness = createWorkerHarness({
      DEMO_MODE: 'false',
      SHOPIFY_SHOP: 'northwind.myshopify.com',
      SHOPIFY_TOKEN: shopifyToken,
      // Missing Gorgias credentials to trigger an internal configuration error
      GORGIAS_DOMAIN: undefined,
      GORGIAS_EMAIL: undefined,
      GORGIAS_API_KEY: undefined,
      GORGIAS_BOT_USER_ID: undefined,
    });

    const res = await harness.call(makeCancelRequest());
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'internal_error' });
    expect(text).not.toContain(TEST_SECRET);
    expect(text).not.toContain(shopifyToken);
  });
});
