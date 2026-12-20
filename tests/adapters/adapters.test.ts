import { describe, expect, it } from 'vitest';
import { createGorgiasPort } from '../../src/adapters/gorgias';
import { createShipBobPort } from '../../src/adapters/shipbob';
import { createShopifyPort, normalizeOrderGid } from '../../src/adapters/shopify';
import { createFetchTransport, redactHeaders } from '../../src/adapters/transport';
import { PortError, TransportError, type HttpRequest, type HttpResponse, type Transport } from '../../src/core/types';

function mockTransport(handler: (req: HttpRequest) => HttpResponse | Promise<HttpResponse>): Transport {
  return async (req) => handler(req);
}

describe('transport helpers', () => {
  it('redacts Authorization and X-Shopify-Access-Token headers case-insensitively without mutating input', () => {
    const input = {
      Authorization: 'Bearer super-secret',
      'X-Shopify-Access-Token': 'shpat_secret',
      'Content-Type': 'application/json',
    };
    const redacted = redactHeaders(input);
    expect(redacted).toEqual({
      Authorization: '[REDACTED]',
      'X-Shopify-Access-Token': '[REDACTED]',
      'Content-Type': 'application/json',
    });
    expect(input.Authorization).toBe('Bearer super-secret');

    const lower = redactHeaders({
      authorization: 'Basic abc',
      'x-shopify-access-token': 'xyz',
    });
    expect(lower.authorization).toBe('[REDACTED]');
    expect(lower['x-shopify-access-token']).toBe('[REDACTED]');
  });

  it('createFetchTransport performs requests and maps network and timeout errors to TransportError', async () => {
    const okTransport = createFetchTransport({
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'X-Custom': 'yes' },
        }),
    });

    const res = await okTransport({
      target: 'shopify.getOrder',
      method: 'POST',
      url: 'https://northwind.myshopify.com/admin/api/2026-10/graphql.json',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(res.headers['x-custom']).toBe('yes');
    expect(res.body).toBe('{"ok":true}');

    const netTransport = createFetchTransport({
      fetchImpl: async () => {
        throw new TypeError('connect ECONNREFUSED');
      },
    });
    await expect(
      netTransport({
        target: 'shopify.getOrder',
        method: 'GET',
        url: 'https://example.test',
        headers: {},
      }),
    ).rejects.toMatchObject({ name: 'TransportError', kind: 'network' });

    const abortTransport = createFetchTransport({
      fetchImpl: async () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      },
    });
    await expect(
      abortTransport({
        target: 'shopify.orderCancel',
        method: 'POST',
        url: 'https://example.test',
        headers: {},
      }),
    ).rejects.toMatchObject({ name: 'TransportError', kind: 'timeout' });
  });
});

describe('ShopifyPort adapter', () => {
  it('normalizes numeric and GID order ids and detects pending authorizations', async () => {
    expect(normalizeOrderGid('5123456789')).toBe('gid://shopify/Order/5123456789');
    expect(normalizeOrderGid('gid://shopify/Order/5123456789')).toBe('gid://shopify/Order/5123456789');

    const sentVariables: Record<string, unknown>[] = [];
    const transport = mockTransport((req) => {
      const parsed = JSON.parse(req.body!) as { variables: Record<string, unknown> };
      sentVariables.push(parsed.variables);
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({
          data: {
            order: {
              id: 'gid://shopify/Order/5123456789',
              legacyResourceId: '5123456789',
              name: '#1042',
              email: 'maya@example.com',
              createdAt: '2026-12-18T10:00:00.000Z',
              cancelledAt: null,
              cancelReason: null,
              displayFinancialStatus: 'AUTHORIZED',
              displayFulfillmentStatus: 'UNFULFILLED',
              totalPriceSet: { shopMoney: { amount: '86.00', currencyCode: 'USD' } },
              totalRefundedSet: { shopMoney: { amount: '0.00', currencyCode: 'USD' } },
              transactions: [
                {
                  id: 'gid://shopify/OrderTransaction/1',
                  kind: 'AUTHORIZATION',
                  status: 'SUCCESS',
                  amountSet: { shopMoney: { amount: '86.00', currencyCode: 'USD' } },
                  gateway: 'shopify_payments',
                  errorCode: null,
                },
              ],
              refunds: [],
            },
          },
        }),
      };
    });

    const shopify = createShopifyPort({ shopDomain: 'northwind.myshopify.com', accessToken: 'tok' }, transport);
    const order = await shopify.getOrder('5123456789');
    expect(sentVariables[0]).toEqual({ id: 'gid://shopify/Order/5123456789' });
    expect(order.hasPendingAuthorization).toBe(true);
    expect(order.legacyId).toBe('5123456789');
  });

  it('classifies Shopify errors accurately across reads and mutations', async () => {
    const makePort = (t: Transport) =>
      createShopifyPort({ shopDomain: 'northwind.myshopify.com', accessToken: 'tok' }, t);

    // Timeout: read -> transient, mutation -> unknown_effect
    const timeoutT: Transport = async () => {
      throw new TransportError('timeout', 'timeout');
    };
    await expect(makePort(timeoutT).getOrder('1')).rejects.toMatchObject({
      name: 'PortError',
      system: 'shopify',
      target: 'shopify.getOrder',
      kind: 'transient',
    });
    await expect(
      makePort(timeoutT).cancelOrder({
        orderId: '1',
        reason: 'CUSTOMER',
        refund: true,
        restock: true,
        notifyCustomer: true,
        staffNote: 'run-1',
      }),
    ).rejects.toMatchObject({
      name: 'PortError',
      system: 'shopify',
      target: 'shopify.orderCancel',
      kind: 'unknown_effect',
    });

    // Network error -> transient even for mutations
    const netT: Transport = async () => {
      throw new TransportError('dns fail', 'network');
    };
    await expect(
      makePort(netT).createRefund({
        orderId: '1',
        amount: { amount: '10.00', currency: 'USD' },
        idempotencyKey: 'k1',
        note: 'n',
        notify: false,
      }),
    ).rejects.toMatchObject({ kind: 'transient' });

    // HTTP 401 -> auth
    await expect(
      makePort(mockTransport(() => ({ status: 401, headers: {}, body: '' }))).getOrder('1'),
    ).rejects.toMatchObject({ kind: 'auth', details: { httpStatus: 401 } });

    // HTTP 503 -> transient for read, unknown_effect for mutation
    const s503 = mockTransport(() => ({ status: 503, headers: {}, body: 'down' }));
    await expect(makePort(s503).getOrder('1')).rejects.toMatchObject({ kind: 'transient' });
    await expect(
      makePort(s503).cancelOrder({
        orderId: '1',
        reason: 'CUSTOMER',
        refund: true,
        restock: true,
        notifyCustomer: true,
        staffNote: 'run-1',
      }),
    ).rejects.toMatchObject({ kind: 'unknown_effect' });

    // GraphQL THROTTLED -> throttled with retryAfterMs
    const throttled = mockTransport(() => ({
      status: 200,
      headers: {},
      body: JSON.stringify({
        errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
        extensions: {
          cost: {
            requestedQueryCost: 200,
            throttleStatus: { currentlyAvailable: 0, restoreRate: 100 },
          },
        },
      }),
    }));
    try {
      await makePort(throttled).getOrder('1');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(PortError);
      const pe = err as PortError;
      expect(pe.kind).toBe('throttled');
      expect(pe.details.retryAfterMs).toBe(2000);
    }

    // data.order === null -> not_found
    const nullOrder = mockTransport(() => ({
      status: 200,
      headers: {},
      body: JSON.stringify({ data: { order: null } }),
    }));
    await expect(makePort(nullOrder).getOrder('999')).rejects.toMatchObject({ kind: 'not_found' });

    // orderCancelUserErrors -> rejected with code
    const userErr = mockTransport(() => ({
      status: 200,
      headers: {},
      body: JSON.stringify({
        data: {
          orderCancel: {
            job: null,
            jobResult: null,
            orderCancelUserErrors: [{ code: 'INVALID', field: ['orderId'], message: 'Pending auth' }],
          },
        },
      }),
    }));
    await expect(
      makePort(userErr).cancelOrder({
        orderId: '1',
        reason: 'CUSTOMER',
        refund: true,
        restock: true,
        notifyCustomer: true,
        staffNote: 'run-1',
      }),
    ).rejects.toMatchObject({ kind: 'rejected', details: { code: 'INVALID' } });
  });
});

describe('ShipBobPort adapter', () => {
  it('handles 401/403, 429 x-retry-after, 503, 422, timeout, and empty findOrder', async () => {
    const makePort = (t: Transport) => createShipBobPort({ token: 'sb-tok', channelId: '56232' }, t);

    expect(await makePort(mockTransport(() => ({ status: 200, headers: {}, body: '[]' }))).findOrder('1')).toBeNull();
    expect(await makePort(mockTransport(() => ({ status: 404, headers: {}, body: '' }))).findOrder('1')).toBeNull();

    await expect(
      makePort(mockTransport(() => ({ status: 403, headers: {}, body: '' }))).findOrder('1'),
    ).rejects.toMatchObject({ kind: 'auth' });

    await expect(
      makePort(
        mockTransport(() => ({
          status: 429,
          headers: { 'x-retry-after': '3' },
          body: JSON.stringify({ statusCode: 429, message: 'Rate limited' }),
        })),
      ).holdShipments([7001]),
    ).rejects.toMatchObject({ kind: 'throttled', details: { retryAfterMs: 3000 } });

    await expect(
      makePort(mockTransport(() => ({ status: 503, headers: {}, body: '{}' }))).cancelOrder(9001),
    ).rejects.toMatchObject({ kind: 'transient' });

    await expect(
      makePort(async () => {
        throw new TransportError('timeout', 'timeout');
      }).holdShipments([7001]),
    ).rejects.toMatchObject({ kind: 'unknown_effect' });

    await expect(
      makePort(
        mockTransport(() => ({
          status: 422,
          headers: {},
          body: JSON.stringify({ code: 'CONFLICT', message: 'Invalid state' }),
        })),
      ).cancelOrder(9001),
    ).rejects.toMatchObject({ kind: 'rejected', details: { code: 'CONFLICT' } });
  });
});

describe('GorgiasPort adapter', () => {
  it('sends Basic auth header and maps 401, 404, 429 Retry-after, 503, 400, and timeout', async () => {
    let seenAuth = '';
    const okPort = createGorgiasPort(
      { domain: 'northwind', email: 'bot@northwind.example', apiKey: 'api-key-123', botUserId: 7 },
      mockTransport((req) => {
        seenAuth = req.headers.Authorization ?? '';
        return { status: 201, headers: {}, body: JSON.stringify({ id: 42 }) };
      }),
    );

    const res = await okPort.addInternalNote(51842, { bodyText: 'hi', bodyHtml: '<p>hi</p>', externalId: 'ext-1' });
    expect(res.messageId).toBe(42);
    expect(seenAuth).toBe(`Basic ${btoa('bot@northwind.example:api-key-123')}`);

    const makePort = (t: Transport) =>
      createGorgiasPort({ domain: 'northwind', email: 'bot@northwind.example', apiKey: 'k', botUserId: 7 }, t);

    await expect(
      makePort(mockTransport(() => ({ status: 401, headers: {}, body: '' }))).hasNote(1, 'e'),
    ).rejects.toMatchObject({ kind: 'auth' });

    await expect(
      makePort(mockTransport(() => ({ status: 404, headers: {}, body: '' }))).hasNote(1, 'e'),
    ).rejects.toMatchObject({ kind: 'not_found' });

    await expect(
      makePort(
        mockTransport(() => ({
          status: 429,
          headers: { 'Retry-after': '4' },
          body: JSON.stringify({ error: { msg: 'Too many' } }),
        })),
      ).addTags(1, ['t']),
    ).rejects.toMatchObject({ kind: 'throttled', details: { retryAfterMs: 4000 } });

    await expect(
      makePort(mockTransport(() => ({ status: 503, headers: {}, body: '' }))).addTags(1, ['t']),
    ).rejects.toMatchObject({ kind: 'transient' });

    await expect(
      makePort(mockTransport(() => ({ status: 400, headers: {}, body: '{}' }))).addTags(1, ['t']),
    ).rejects.toMatchObject({ kind: 'rejected' });

    await expect(
      makePort(async () => {
        throw new TransportError('timeout', 'timeout');
      }).addInternalNote(1, { bodyText: 'a', bodyHtml: 'a', externalId: 'e' }),
    ).rejects.toMatchObject({ kind: 'unknown_effect' });
  });
});
