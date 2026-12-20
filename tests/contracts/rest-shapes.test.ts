import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import type { HttpRequest, Scenario } from '../../src/core/types';
import { createWorld } from '../../src/sim/world';

function makeScenario(overrides: Partial<Scenario> = {}): Scenario {
  return {
    id: 'rest-contract',
    title: 'REST contract test',
    summary: 'Checks ShipBob 2026-07 and Gorgias REST wire shapes.',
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
    warehouse: {
      orderId: 9001,
      shipments: [
        { id: 7001, status: 'Processing', statusDetails: [], skus: ['NW-JKT-M'] },
        { id: 7002, status: 'Processing', statusDetails: [], skus: ['NW-HAT-S'] },
      ],
    },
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
    group: 'warehouse',
    ...overrides,
  };
}

function extractOpenApiJson(mdPath: string): Record<string, unknown> {
  const text = readFileSync(mdPath, 'utf8');
  const match = /```json\s*([\s\S]*?)```/.exec(text);
  if (!match) {
    throw new Error(`No OpenAPI JSON block found in ${mdPath}`);
  }
  return JSON.parse(match[1]!) as Record<string, unknown>;
}

describe('ShipBob 2026-07 REST wire contract', () => {
  const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false });

  const validateBulkPlaceHoldReq = ajv.compile({
    type: 'object',
    required: ['shipment_ids'],
    properties: {
      shipment_ids: { type: 'array', minItems: 1, items: { type: 'integer' } },
      reserve_inventory: { type: 'boolean' },
    },
    additionalProperties: false,
  });

  const validateBulkHoldRes = ajv.compile({
    type: 'object',
    required: ['summary', 'results'],
    properties: {
      summary: {
        type: 'object',
        required: ['total', 'successful', 'failed'],
        properties: {
          total: { type: 'integer' },
          successful: { type: 'integer' },
          failed: { type: 'integer' },
        },
      },
      results: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'is_success'],
          properties: {
            id: { type: 'integer' },
            is_success: { type: 'boolean' },
            error: {
              type: ['object', 'null'],
              properties: {
                code: { type: 'string' },
                message: { type: ['string', 'null'] },
              },
            },
          },
        },
      },
    },
  });

  const validateBulkReleaseReq = ajv.compile({
    type: 'object',
    required: ['shipment_ids'],
    properties: {
      shipment_ids: { type: 'array', minItems: 1, items: { type: 'integer' } },
    },
    additionalProperties: false,
  });

  const validateCancelOrderRes = ajv.compile({
    type: 'object',
    required: ['order_id', 'status', 'canceled_shipment_results'],
    properties: {
      order_id: { type: 'integer' },
      status: { enum: ['Success', 'Failure', 'PartialSuccess'] },
      canceled_shipment_results: {
        type: 'array',
        items: {
          type: 'object',
          required: ['shipment_id', 'is_success'],
          properties: {
            shipment_id: { type: 'integer' },
            action: { type: 'string' },
            is_success: { type: 'boolean' },
            reason: { type: ['string', 'null'] },
          },
        },
      },
    },
  });

  it('matches ShipBob 2026-07 reference request and response shapes across all endpoints', async () => {
    const capturedHeaders: Record<string, Record<string, string>> = {};
    const world = createWorld({ scenario: makeScenario(), seed: 11 });

    // Spy on wire headers sent by the ShipBob adapter
    const spyTransport = async (req: HttpRequest) => {
      capturedHeaders[req.target] = { ...req.headers };
      return world.transport(req);
    };

    const { createShipBobPort } = await import('../../src/adapters/shipbob');
    const shipbob = createShipBobPort({ token: 'secret-token', channelId: '56232' }, spyTransport);

    const found = await shipbob.findOrder('5123456789');
    expect(found?.id).toBe(9001);

    const held = await shipbob.holdShipments([7001, 7002]);
    expect(held.every((r) => r.ok)).toBe(true);

    const released = await shipbob.releaseShipments([7002]);
    expect(released[0]?.ok).toBe(true);

    const cancelled = await shipbob.cancelOrder(9001);
    expect(cancelled.status).toBe('Success');

    expect(capturedHeaders['warehouse.cancel']?.shipbob_channel_id).toBe('56232');
    expect(capturedHeaders['warehouse.findOrder']?.Authorization).toBe('Bearer secret-token');

    const calls = world.calls();
    const findCall = calls.find((c) => c.target === 'warehouse.findOrder')!;
    expect(findCall.url).toBe('https://api.shipbob.com/2026-07/order?ReferenceIds=5123456789');
    expect(Array.isArray(findCall.responseBody)).toBe(true);

    const holdCall = calls.find((c) => c.target === 'warehouse.hold')!;
    expect(holdCall.url).toBe('https://api.shipbob.com/2026-07/shipment:bulkPlaceOnHold');
    expect(validateBulkPlaceHoldReq(holdCall.requestBody)).toBe(true);
    expect(validateBulkHoldRes(holdCall.responseBody)).toBe(true);

    const releaseCall = calls.find((c) => c.target === 'warehouse.release')!;
    expect(releaseCall.url).toBe('https://api.shipbob.com/2026-07/shipment:bulkReleaseHold');
    expect(validateBulkReleaseReq(releaseCall.requestBody)).toBe(true);
    expect(validateBulkHoldRes(releaseCall.responseBody)).toBe(true);

    const cancelCall = calls.find((c) => c.target === 'warehouse.cancel')!;
    expect(cancelCall.url).toBe('https://api.shipbob.com/2026-07/order/9001:cancel');
    expect(validateCancelOrderRes(cancelCall.responseBody)).toBe(true);
  });
});

describe('Gorgias REST wire contract', () => {
  const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false });

  it('validates addNote and addTags requests against the saved Gorgias OpenAPI definitions', async () => {
    const createMsgDoc = extractOpenApiJson(
      resolve(process.cwd(), 'docs', 'reference', 'gorgias', 'create-ticket-message.md'),
    );
    const createTagsDoc = extractOpenApiJson(
      resolve(process.cwd(), 'docs', 'reference', 'gorgias', 'create-ticket-tags.md'),
    );

    const msgComponents = (createMsgDoc.components as { schemas: Record<string, unknown> }).schemas;
    const msgSchema = {
      $ref: '#/components/schemas/CreateMessage',
      components: { schemas: msgComponents },
    };
    const validateCreateMsg = ajv.compile(msgSchema);

    const tagsPath = (
      createTagsDoc.paths as Record<
        string,
        { post: { requestBody: { content: { 'application/json': { schema: Record<string, unknown> } } } } }
      >
    )['/api/tickets/{ticket_id}/tags']!;
    const validateCreateTags = ajv.compile(tagsPath.post.requestBody.content['application/json'].schema);

    const world = createWorld({ scenario: makeScenario(), seed: 12 });
    const ports = world.ports();

    const { messageId } = await ports.gorgias.addInternalNote(51842, {
      bodyText: 'Cancelled order #1042.',
      bodyHtml: '<p>Cancelled order #1042.</p>',
      externalId: 'run-123',
    });
    expect(messageId).toBeGreaterThan(0);

    const exists = await ports.gorgias.hasNote(51842, 'run-123');
    expect(exists).toBe(true);

    await ports.gorgias.addTags(51842, ['stop-safely', 'stop-safely/cancelled']);

    const calls = world.calls();
    const noteCall = calls.find((c) => c.target === 'gorgias.addNote')!;
    expect(noteCall.url).toBe('https://northwind.gorgias.com/api/tickets/51842/messages');
    expect(noteCall.status).toBe(201);
    expect(validateCreateMsg(noteCall.requestBody), JSON.stringify(validateCreateMsg.errors)).toBe(true);

    const ticketCall = calls.find((c) => c.target === 'gorgias.getTicket')!;
    expect(ticketCall.url).toBe('https://northwind.gorgias.com/api/tickets/51842');
    expect(ticketCall.status).toBe(200);

    const tagsCall = calls.find((c) => c.target === 'gorgias.addTags')!;
    expect(tagsCall.url).toBe('https://northwind.gorgias.com/api/tickets/51842/tags');
    expect(tagsCall.status).toBe(201);
    expect(validateCreateTags(tagsCall.requestBody), JSON.stringify(validateCreateTags.errors)).toBe(true);
  });
});
