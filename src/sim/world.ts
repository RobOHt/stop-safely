import {
  TransportError,
  type CallRecord,
  type CallTarget,
  type CreateWorld,
  type CreateWorldOptions,
  type HttpRequest,
  type HttpResponse,
  type Ports,
  type SimWorld,
  type SystemId,
  type SystemsSnapshot,
  type Transport,
} from '../core/types';
import { createGorgiasPort } from '../adapters/gorgias';
import { createShipBobPort } from '../adapters/shipbob';
import { createShopifyPort } from '../adapters/shopify';
import { VirtualClock } from './clock';
import { createFaultController } from './faults';
import { createGorgiasSimulator } from './gorgias-sim';
import { createPrng, type Prng } from './prng';
import { createShipBobSimulator } from './shipbob-sim';
import { createShopifySimulator, type SimHandleResult } from './shopify-sim';

const DEFAULT_START_MS = Date.UTC(2026, 11, 18, 12, 0, 0);

function computeStartTimeMs(createdAt: string, cancelledAt: string | null): number {
  const createdMs = Date.parse(createdAt);
  let startMs = Number.isFinite(createdMs) ? createdMs + 2 * 60 * 60 * 1000 : DEFAULT_START_MS;
  if (cancelledAt) {
    const cancelledMs = Date.parse(cancelledAt);
    if (Number.isFinite(cancelledMs) && cancelledMs >= startMs) {
      startMs = cancelledMs + 60 * 1000;
    }
  }
  return startMs;
}

function drawLatencyMs(target: CallTarget, prng: Prng): number {
  switch (target) {
    case 'shopify.getOrder':
    case 'shopify.getCancelJob':
      return prng.nextInt(180, 320);
    case 'shopify.orderCancel':
      return prng.nextInt(350, 600);
    case 'shopify.refundCreate':
      return prng.nextInt(500, 900);
    case 'warehouse.findOrder':
      return prng.nextInt(250, 450);
    case 'warehouse.hold':
    case 'warehouse.release':
    case 'warehouse.cancel':
      return prng.nextInt(300, 800);
    case 'gorgias.getTicket':
    case 'gorgias.addNote':
    case 'gorgias.addTags':
      return prng.nextInt(150, 400);
  }
}

function resolveSystemByHost(urlStr: string): SystemId {
  const host = new URL(urlStr).hostname.toLowerCase();
  if (host.endsWith('.myshopify.com')) return 'shopify';
  if (host === 'api.shipbob.com' || host.endsWith('.shipbob.com')) return 'warehouse';
  if (host.endsWith('.gorgias.com')) return 'gorgias';
  throw new TransportError(`Unknown simulated host: ${host}`, 'network');
}

function parseJsonOrNull(body: string | undefined): unknown {
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

function extractOperationName(system: SystemId, requestBody: unknown): string | null {
  if (system !== 'shopify') return null;
  if (requestBody && typeof requestBody === 'object' && !Array.isArray(requestBody)) {
    const op = (requestBody as Record<string, unknown>).operationName;
    if (typeof op === 'string' && op.length > 0) return op;
  }
  return null;
}

export const createWorld: CreateWorld = (opts: CreateWorldOptions): SimWorld => {
  const { scenario, seed } = opts;
  const prng = createPrng(seed);
  const clock = new VirtualClock(computeStartTimeMs(scenario.order.createdAt, scenario.order.cancelledAt));
  const faults = createFaultController(scenario.faults);

  const shopifySim = createShopifySimulator(scenario.order, clock, prng);
  const shipBobSim = createShipBobSimulator(scenario.warehouse, scenario.order, clock);
  const gorgiasSim = createGorgiasSimulator(scenario.ticket, clock);

  const recordedCalls: CallRecord[] = [];
  let nextCallId = 1;

  function dispatch(system: SystemId, req: HttpRequest, fault: ReturnType<typeof faults.nextFault>): SimHandleResult {
    switch (system) {
      case 'shopify':
        return shopifySim.handle(req, fault);
      case 'warehouse':
        return shipBobSim.handle(req, fault);
      case 'gorgias':
        return gorgiasSim.handle(req, fault);
    }
  }

  async function executeTransport(req: HttpRequest, sink?: (call: CallRecord) => void): Promise<HttpResponse> {
    const system = resolveSystemByHost(req.url);
    const fault = faults.nextFault(req.target);
    const startedAt = clock.now();
    const callId = nextCallId++;
    const requestBody = parseJsonOrNull(req.body);
    const operationName = extractOperationName(system, requestBody);

    if (fault === 'error_after_effect') {
      // Apply the write first, then wait 3,000 virtual ms and throw a timeout error.
      const result = dispatch(system, req, null);
      await clock.sleep(3000);
      const record: CallRecord = {
        id: callId,
        system,
        target: req.target,
        method: req.method,
        url: req.url,
        operationName,
        requestBody,
        status: null,
        responseBody: null,
        startedAt,
        endedAt: clock.now(),
        fault,
        effectApplied: result.effectApplied,
      };
      recordedCalls.push(record);
      sink?.(record);
      throw new TransportError(`Request to ${req.target} timed out`, 'timeout');
    }

    const baseLatency = drawLatencyMs(req.target, prng);
    const totalLatency = baseLatency + (fault === 'slow' ? 6000 : 0);
    await clock.sleep(totalLatency);

    const result = dispatch(system, req, fault);
    const record: CallRecord = {
      id: callId,
      system,
      target: req.target,
      method: req.method,
      url: req.url,
      operationName,
      requestBody,
      status: result.response.status,
      responseBody: parseJsonOrNull(result.response.body),
      startedAt,
      endedAt: clock.now(),
      fault,
      effectApplied: result.effectApplied,
    };
    recordedCalls.push(record);
    sink?.(record);
    return result.response;
  }

  const transport: Transport = (req) => executeTransport(req);

  function snapshot(): SystemsSnapshot {
    return {
      shopify: shopifySim.snapshot(),
      warehouse: shipBobSim.snapshot(),
      gorgias: gorgiasSim.snapshot(),
    };
  }

  function calls(): CallRecord[] {
    return [...recordedCalls];
  }

  function ports(sink?: (call: CallRecord) => void): Ports {
    const scopedTransport: Transport = (req) => executeTransport(req, sink);
    return {
      shopify: createShopifyPort(
        {
          shopDomain: 'northwind.myshopify.com',
          accessToken: 'sim-shopify-token',
        },
        scopedTransport,
      ),
      warehouse: scenario.warehouse
        ? createShipBobPort(
            {
              token: 'sim-shipbob-token',
              channelId: '56232',
            },
            scopedTransport,
          )
        : null,
      gorgias: createGorgiasPort(
        {
          domain: 'northwind',
          email: 'bot@northwind.example',
          apiKey: 'sim-gorgias-key',
          botUserId: 1,
        },
        scopedTransport,
      ),
    };
  }

  return {
    clock,
    transport,
    snapshot,
    calls,
    ports,
  };
};
