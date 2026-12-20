import { buildIdempotencyKey } from '../../src/core/engine';
import { getScenarioById } from '../../src/scenarios/catalog';
import { validateCancelRequest, verifyBearerAuth } from './auth';
import { isDemoMode, type Env } from './env';
import { OrderRunDO, type RunDispatchPayload } from './journal-do';

export { OrderRunDO };
export type { Env };

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function parseOptionalSeed(headerValue: string | null): number {
  if (!headerValue) return 1;
  const parsed = Number(headerValue.trim());
  if (Number.isFinite(parsed) && Number.isInteger(parsed) && parsed > 0) {
    return parsed;
  }
  return 1;
}

const worker: ExportedHandler<Env> = {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);
      const demoMode = isDemoMode(env);

      if (url.pathname === '/healthz') {
        if (request.method !== 'GET') {
          return jsonResponse(405, { error: 'method_not_allowed' }, { Allow: 'GET' });
        }
        return jsonResponse(200, {
          ok: true,
          service: 'stop-safely',
          demoMode,
        });
      }

      if (url.pathname === '/v1/cancel-order') {
        if (request.method !== 'POST') {
          return jsonResponse(405, { error: 'method_not_allowed' }, { Allow: 'POST' });
        }

        if (!verifyBearerAuth(request.headers.get('Authorization'), env.MERCHANT_SECRET)) {
          return jsonResponse(401, { error: 'unauthorized' });
        }

        let rawBody: unknown;
        try {
          rawBody = await request.json();
        } catch {
          return jsonResponse(400, {
            error: 'invalid_request',
            details: ['Request body must be valid JSON.'],
          });
        }

        const validation = validateCancelRequest(rawBody);
        if (!validation.ok) {
          return jsonResponse(400, {
            error: 'invalid_request',
            details: validation.details,
          });
        }

        let demoScenarioId: string | undefined;
        let demoSeed: number | undefined;
        if (demoMode) {
          const headerScenario = request.headers.get('x-demo-scenario')?.trim();
          const chosenScenario = headerScenario && headerScenario.length > 0 ? headerScenario : 'clean-cancel';
          if (!getScenarioById(chosenScenario)) {
            return jsonResponse(400, {
              error: 'invalid_request',
              details: ['Unknown x-demo-scenario header value.'],
            });
          }
          demoScenarioId = chosenScenario;
          demoSeed = parseOptionalSeed(request.headers.get('x-demo-seed'));
        }

        const shopDomain = (env.SHOPIFY_SHOP ?? (demoMode ? 'northwind.myshopify.com' : '')).trim();
        if (!shopDomain) {
          return jsonResponse(500, { error: 'internal_error' });
        }

        const idempotencyKey = buildIdempotencyKey(shopDomain, validation.value.order_id);
        const doId = env.ORDER_RUNS.idFromName(idempotencyKey);
        const stub = env.ORDER_RUNS.get(doId);

        const dispatchPayload: RunDispatchPayload = {
          request: validation.value,
          idempotencyKey,
          shopDomain,
          demoScenarioId,
          demoSeed,
        };

        const doResponse = await stub.fetch('https://order-run.internal/run', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(dispatchPayload),
        });

        if (doResponse.status !== 200) {
          return jsonResponse(500, { error: 'internal_error' });
        }

        const actionResponse = await doResponse.json();
        return jsonResponse(200, actionResponse);
      }

      return jsonResponse(404, { error: 'not_found' });
    } catch {
      return jsonResponse(500, { error: 'internal_error' });
    }
  },
};

export default worker;
