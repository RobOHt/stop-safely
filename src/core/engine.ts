import { runSafeCancel } from '../actions/safe-cancel';
import { buildOutcomeMessage, formatOrderName } from './messages';
import type {
  ActionResponse,
  CancelRequest,
  Clock,
  EngineDeps,
  HandleCancel,
  NoteRecord,
  ResponseVia,
  RunState,
  Trace,
} from './types';

export function normalizeLegacyOrderId(orderId: string): string {
  const trimmed = orderId.trim();
  const gidPrefix = 'gid://shopify/Order/';
  if (trimmed.startsWith(gidPrefix)) {
    return trimmed.slice(gidPrefix.length).trim();
  }
  return trimmed;
}

export function buildIdempotencyKey(shopDomain: string, orderId: string): string {
  const domain = shopDomain.trim().toLowerCase();
  const legacyId = normalizeLegacyOrderId(orderId);
  return `cancel:${domain}:${legacyId}`;
}

interface SchedulableClock extends Clock {
  schedule(delayMs: number, fn: () => void): () => void;
}

function isSchedulableClock(clock: Clock): clock is SchedulableClock {
  return typeof (clock as Partial<SchedulableClock>).schedule === 'function';
}

function buildInProgressResponse(params: {
  runId: string;
  orderName: string | null;
  legacyOrderId: string;
  checkAgainSeconds: number;
  hasWarehouse: boolean;
  deps: EngineDeps;
}): ActionResponse {
  const formattedName = formatOrderName(params.orderName, params.legacyOrderId);
  const built = buildOutcomeMessage({
    outcome: 'IN_PROGRESS',
    handoverReason: null,
    orderName: formattedName,
    refundState: 'NONE',
    refundAmount: null,
    holdKept: false,
    policy: params.deps.policy,
  });

  return {
    outcome: 'IN_PROGRESS',
    handover_reason: null,
    say_to_shopper: built.sayToShopper,
    order_name: params.orderName,
    shopify: { status: 'UNKNOWN' },
    refund: { status: 'NONE', amount: null, currency: null },
    warehouse: { status: params.hasWarehouse ? 'OPEN' : 'NOT_CONNECTED' },
    safe_to_retry: false,
    check_again_after_seconds: params.checkAgainSeconds,
    run_id: params.runId,
  };
}

function readOrderNameFromSteps(steps: Record<string, unknown>): string | null {
  const readOrder = steps.read_order;
  if (readOrder && typeof readOrder === 'object' && 'name' in readOrder) {
    const name = (readOrder as { name?: unknown }).name;
    if (typeof name === 'string' && name.length > 0) {
      return name;
    }
  }
  return null;
}

export const handleCancel: HandleCancel = async (
  request: CancelRequest,
  deps: EngineDeps,
  via: ResponseVia = 'initial',
): Promise<{ response: ActionResponse; settled: Promise<Trace> }> => {
  const { clock, journal, policy, recorder, shopDomain, ports } = deps;
  const startedAt = clock.now();
  const legacyOrderId = normalizeLegacyOrderId(request.order_id);
  const idempotencyKey = buildIdempotencyKey(shopDomain, request.order_id);

  type LockDecision =
    | { kind: 'immediate'; runId: string; response: ActionResponse; detail: string }
    | { kind: 'start'; runState: RunState };

  const decision = await journal.withLock<LockDecision>(idempotencyKey, async () => {
    const existing = await journal.get(idempotencyKey);

    if (existing && (existing.status === 'running' || existing.status === 'background')) {
      const knownName = existing.response?.order_name ?? readOrderNameFromSteps(existing.steps);
      const inProgress = buildInProgressResponse({
        runId: existing.runId,
        orderName: knownName,
        legacyOrderId,
        checkAgainSeconds: 10,
        hasWarehouse: ports.warehouse !== null,
        deps,
      });
      return {
        kind: 'immediate',
        runId: existing.runId,
        response: inProgress,
        detail: `Run ${existing.runId} is already ${existing.status}; returning IN_PROGRESS without external calls.`,
      };
    }

    if (
      existing &&
      existing.status === 'done' &&
      existing.response &&
      (!existing.response.safe_to_retry || via === 'follow_up')
    ) {
      return {
        kind: 'immediate',
        runId: existing.runId,
        response: existing.response,
        detail: `Run ${existing.runId} already finished; returning stored response without external calls.`,
      };
    }

    const attempt = existing ? existing.attempt + 1 : 1;
    const runId = deps.ids.runId();
    const runState: RunState = {
      runId,
      idempotencyKey,
      attempt,
      status: 'running',
      steps: {},
      response: null,
      updatedAt: clock.now(),
    };
    await journal.put(runState);
    return { kind: 'start', runState };
  });

  if (decision.kind === 'immediate') {
    const at = clock.now();
    recorder.event({ type: 'decision', at, step: 'idempotency', detail: decision.detail });
    recorder.event({ type: 'respond', at, outcome: decision.response.outcome, via });
    const trace: Trace = {
      runId: decision.runId,
      mode: 'safe',
      idempotencyKey,
      request,
      startedAt,
      endedAt: at,
      events: recorder.events(),
      calls: recorder.calls(),
      responses: [{ at, via, response: decision.response }],
      final: decision.response,
      notes: [],
      tagsAdded: [],
    };
    return { response: decision.response, settled: Promise.resolve(trace) };
  }

  const runState = decision.runState;
  const runId = runState.runId;
  const responses: Trace['responses'] = [];
  let latestOrderName: string | null = null;
  let pendingFinalResponse: ActionResponse | null = null;
  let syncResolved = false;
  let resolveSyncResponse!: (response: ActionResponse) => void;

  const syncResponsePromise = new Promise<ActionResponse>((resolve) => {
    resolveSyncResponse = resolve;
  });

  function emitSyncResponse(response: ActionResponse): void {
    if (syncResolved) return;
    syncResolved = true;
    const at = clock.now();
    responses.push({ at, via, response });
    recorder.event({ type: 'respond', at, outcome: response.outcome, via });
    resolveSyncResponse(response);
  }

  let cancelBudgetTimer: (() => void) | null = null;

  const onBudgetExpired = () => {
    if (syncResolved) return;
    if (pendingFinalResponse !== null) {
      recorder.event({
        type: 'background',
        at: clock.now(),
        detail: 'Response budget reached while writing the Gorgias note; answering shopper now and retrying note in the background.',
      });
      emitSyncResponse(pendingFinalResponse);
      return;
    }

    const inProgress = buildInProgressResponse({
      runId,
      orderName: latestOrderName,
      legacyOrderId,
      checkAgainSeconds: 30,
      hasWarehouse: ports.warehouse !== null,
      deps,
    });
    runState.status = 'background';
    runState.updatedAt = clock.now();
    void journal.put(runState);

    recorder.event({
      type: 'background',
      at: clock.now(),
      detail: 'Response budget reached; returning IN_PROGRESS and continuing work in the background.',
    });
    emitSyncResponse(inProgress);
  };

  if (isSchedulableClock(clock)) {
    cancelBudgetTimer = clock.schedule(policy.responseBudgetMs, onBudgetExpired);
  } else {
    void clock.sleep(policy.responseBudgetMs).then(onBudgetExpired);
  }

  const settled: Promise<Trace> = (async () => {
    let finalResponse: ActionResponse;
    let notes: NoteRecord[] = [];
    let tagsAdded: string[] = [];

    try {
      const result = await runSafeCancel(request, deps, runState, {
        onOrderName: (name) => {
          latestOrderName = name;
        },
        onFinalResponseReady: (resp) => {
          pendingFinalResponse = resp;
        },
      });
      finalResponse = result.response;
      notes = result.notes;
      tagsAdded = result.tagsAdded;
    } finally {
      cancelBudgetTimer?.();
    }

    await journal.withLock(idempotencyKey, async () => {
      runState.status = 'done';
      runState.response = finalResponse;
      runState.updatedAt = clock.now();
      await journal.put(runState);
    });

    if (!syncResolved) {
      emitSyncResponse(finalResponse);
    }

    const endedAt = clock.now();
    return {
      runId,
      mode: 'safe',
      idempotencyKey,
      request,
      startedAt,
      endedAt,
      events: recorder.events(),
      calls: recorder.calls(),
      responses,
      final: finalResponse,
      notes,
      tagsAdded,
    };
  })();

  const response = await syncResponsePromise;
  return { response, settled };
};
