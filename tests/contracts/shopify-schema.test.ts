import { describe, expect, it } from 'vitest';
import { executeSync, parse } from 'graphql';
import { SHOPIFY_OPERATIONS, type ShopifyOperationName } from '../../src/adapters/shopify';
import { loadShopifyClientSchema, validateShopifySchema } from '../../src/contracts/shopify-schema';
import type { Scenario } from '../../src/core/types';
import { createWorld } from '../../src/sim/world';

function makeBaseScenario(overrides: Partial<Scenario> = {}): Scenario {
  return {
    id: 'contract-test',
    title: 'Contract test',
    summary: 'Validates Shopify wire responses against the 2026-10 introspection schema.',
    order: {
      legacyId: '5123456789',
      name: '#1042',
      email: 'maya.chen@example.com',
      createdAt: '2026-12-18T10:00:00.000Z',
      total: { amount: '86.00', currency: 'USD' },
      lineItems: [{ sku: 'NW-JKT-M', title: 'Rain Jacket', quantity: 1, price: { amount: '86.00', currency: 'USD' } }],
      financialStatus: 'PAID',
      fulfillmentStatus: 'UNFULFILLED',
      cancelledAt: null,
      hasPendingAuthorization: false,
      gateway: 'shopify_payments',
    },
    warehouse: null,
    ticket: { ticketId: 51842, customerEmail: 'maya.chen@example.com' },
    request: {
      ticket_id: 51842,
      order_id: '5123456789',
      customer_email: 'maya.chen@example.com',
      reason: 'CUSTOMER',
      shopper_confirmed: true,
    },
    faults: [],
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'basics',
    ...overrides,
  };
}

describe('Shopify Admin GraphQL 2026-10 contract', () => {
  const schema = loadShopifyClientSchema();

  it('validates all four GraphQL operation documents against the 2026-10 introspection schema', () => {
    const result = validateShopifySchema();
    expect(result.shopifyVersion).toBe('2026-10');
    expect(result.operations.map((o) => o.name)).toEqual([
      'GetOrder',
      'OrderCancel',
      'GetCancelJob',
      'RefundCreate',
    ]);
    for (const op of result.operations) {
      expect(op.errors, `Operation ${op.name} failed schema validation: ${op.errors.join('; ')}`).toEqual([]);
      expect(op.valid).toBe(true);
    }
  });

  it('type-checks every Shopify simulator response against the 2026-10 client schema', async () => {
    function assertMatchesSchema(
      operationName: ShopifyOperationName,
      variables: Record<string, unknown>,
      wireResponse: { data?: Record<string, unknown> },
    ) {
      expect(wireResponse.data).toBeDefined();
      const rootValue = structuredClone(wireResponse.data) as Record<string, unknown>;
      // Abstract Node type resolution for GetCancelJob
      if (operationName === 'GetCancelJob' && rootValue.node && typeof rootValue.node === 'object') {
        (rootValue.node as Record<string, unknown>).__typename = 'OrderCancelJobResult';
      }

      const execResult = executeSync({
        schema,
        document: parse(SHOPIFY_OPERATIONS[operationName]),
        rootValue,
        variableValues: variables,
      });

      expect(
        execResult.errors ?? [],
        `Simulator response for ${operationName} failed schema execution: ${JSON.stringify(execResult.errors)}`,
      ).toEqual([]);
      expect(execResult.data).toEqual(wireResponse.data);
    }

    // 1. Happy path: GetOrder -> OrderCancel -> GetCancelJob (STARTED & SUCCEEDED) -> GetOrder (cancelled) -> RefundCreate
    const world = createWorld({
      scenario: makeBaseScenario({
        faults: [{ target: 'shopify.orderCancel', kind: 'refund_failed', times: 1 }],
      }),
      seed: 42,
    });
    const ports = world.ports();

    await ports.shopify.getOrder('5123456789');
    const { jobId } = await ports.shopify.cancelOrder({
      orderId: '5123456789',
      reason: 'CUSTOMER',
      refund: true,
      restock: true,
      notifyCustomer: true,
      staffNote: 'stop-safely run test-1',
    });
    await ports.shopify.getCancelJob(jobId); // STARTED
    await world.clock.sleep(3000);
    await ports.shopify.getCancelJob(jobId); // SUCCEEDED
    await ports.shopify.getOrder('5123456789'); // cancelled with failed refund
    await ports.shopify.createRefund({
      orderId: '5123456789',
      amount: { amount: '86.00', currency: 'USD' },
      idempotencyKey: 'refund:test-1:1',
      note: 'Repair refund',
      notify: true,
    });

    // 2. Rejected orderCancel (userErrors) & job_failed GetCancelJob
    const authWorld = createWorld({
      scenario: makeBaseScenario({
        order: {
          ...makeBaseScenario().order,
          hasPendingAuthorization: true,
        },
      }),
      seed: 7,
    });
    await expect(
      authWorld.ports().shopify.cancelOrder({
        orderId: '5123456789',
        reason: 'CUSTOMER',
        refund: true,
        restock: true,
        notifyCustomer: true,
        staffNote: 'stop-safely run test-2',
      }),
    ).rejects.toThrow();

    const failJobWorld = createWorld({
      scenario: makeBaseScenario({
        faults: [{ target: 'shopify.orderCancel', kind: 'job_failed', times: 1 }],
      }),
      seed: 9,
    });
    const fjPorts = failJobWorld.ports();
    const { jobId: failJobId } = await fjPorts.shopify.cancelOrder({
      orderId: '5123456789',
      reason: 'CUSTOMER',
      refund: true,
      restock: true,
      notifyCustomer: true,
      staffNote: 'stop-safely run test-3',
    });
    await failJobWorld.clock.sleep(3000);
    await fjPorts.shopify.getCancelJob(failJobId);

    const allCalls = [...world.calls(), ...authWorld.calls(), ...failJobWorld.calls()].filter(
      (c) => c.system === 'shopify',
    );
    expect(allCalls.length).toBeGreaterThanOrEqual(8);

    for (const call of allCalls) {
      const reqBody = call.requestBody as { operationName: ShopifyOperationName; variables: Record<string, unknown> };
      const resBody = call.responseBody as { data?: Record<string, unknown> };
      assertMatchesSchema(reqBody.operationName, reqBody.variables, resBody);
    }
  });
});
