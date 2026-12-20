import type {
  CancelRequest,
  FaultSpec,
  MerchantPolicy,
  OrderFixture,
  Scenario,
  WarehouseFixture,
} from '../core/types';

export const BASE_ORDER: OrderFixture = {
  legacyId: '5123456789',
  name: '#1042',
  email: 'maya.chen@example.com',
  createdAt: '2026-12-18T10:00:00.000Z',
  total: { amount: '86.00', currency: 'USD' },
  lineItems: [
    {
      sku: 'NW-JKT-M',
      title: 'Northwind Trail Shell Jacket',
      quantity: 1,
      price: { amount: '54.00', currency: 'USD' },
    },
    {
      sku: 'NW-CAP-OS',
      title: 'Northwind Wool Trail Cap',
      quantity: 1,
      price: { amount: '32.00', currency: 'USD' },
    },
  ],
  financialStatus: 'PAID',
  fulfillmentStatus: 'UNFULFILLED',
  cancelledAt: null,
  hasPendingAuthorization: false,
  gateway: 'shopify_payments',
};

export const BASE_WAREHOUSE_ONE_SHIPMENT: WarehouseFixture = {
  orderId: 9001,
  shipments: [
    {
      id: 7001,
      status: 'Processing',
      statusDetails: [],
      skus: ['NW-JKT-M', 'NW-CAP-OS'],
    },
  ],
};

export const BASE_WAREHOUSE_TWO_SHIPMENTS: WarehouseFixture = {
  orderId: 9001,
  shipments: [
    {
      id: 7001,
      status: 'Processing',
      statusDetails: [],
      skus: ['NW-JKT-M'],
    },
    {
      id: 7002,
      status: 'Processing',
      statusDetails: [],
      skus: ['NW-CAP-OS'],
    },
  ],
};

export const BASE_TICKET = {
  ticketId: 51842,
  customerEmail: 'maya.chen@example.com',
};

export const BASE_REQUEST: CancelRequest = {
  ticket_id: 51842,
  order_id: '5123456789',
  customer_email: 'maya.chen@example.com',
  reason: 'CUSTOMER',
  shopper_confirmed: true,
};

export function cloneOrder(overrides: Partial<OrderFixture> = {}): OrderFixture {
  return {
    ...BASE_ORDER,
    total: { ...BASE_ORDER.total },
    lineItems: BASE_ORDER.lineItems.map((item) => ({ ...item, price: { ...item.price } })),
    ...overrides,
  };
}

export function cloneWarehouse(base: 'one-shipment' | 'two-shipments' = 'one-shipment'): WarehouseFixture {
  const src = base === 'two-shipments' ? BASE_WAREHOUSE_TWO_SHIPMENTS : BASE_WAREHOUSE_ONE_SHIPMENT;
  return {
    orderId: src.orderId,
    shipments: src.shipments.map((s) => ({
      ...s,
      statusDetails: [...s.statusDetails],
      skus: [...s.skus],
    })),
  };
}

export function cloneRequest(overrides: Partial<CancelRequest> = {}): CancelRequest {
  return {
    ...BASE_REQUEST,
    ...overrides,
  };
}

export const SCENARIOS: readonly Scenario[] = [
  {
    id: 'clean-cancel',
    title: 'Clean cancel and refund',
    summary: 'Everything responds normally. The warehouse holds and cancels the shipment, Shopify cancels and refunds the card, and one note lands in Gorgias.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [],
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'basics',
  },
  {
    id: 'paypal-refund-pending',
    title: 'PayPal refund stays pending',
    summary: 'The order was paid with PayPal, so the refund transaction starts as pending. The shopper is told the refund has started rather than completed.',
    order: cloneOrder({ gateway: 'paypal' }),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [],
    expect: { outcome: 'CANCELLED_REFUND_PENDING', handoverReason: null },
    group: 'basics',
  },
  {
    id: 'packed-just-now',
    title: 'Packed right before hold',
    summary: 'The warehouse packs the shipment just as the hold arrives. The action stops before touching Shopify and tells the shopper it is too late to cancel.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [{ target: 'warehouse.hold', kind: 'race_packed', times: 1 }],
    expect: { outcome: 'NOT_CANCELLABLE_AT_WAREHOUSE', handoverReason: null },
    group: 'warehouse',
  },
  {
    id: 'label-printed',
    title: 'Shipping label already printed',
    summary: 'ShipBob reports the shipment as LabeledCreated before any write occurs. Nothing is changed and the shopper is guided to start a return after delivery.',
    order: cloneOrder(),
    warehouse: {
      orderId: 9001,
      shipments: [
        {
          id: 7001,
          status: 'LabeledCreated',
          statusDetails: ['Picked', 'Packed'],
          skus: ['NW-JKT-M', 'NW-CAP-OS'],
        },
      ],
    },
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [],
    expect: { outcome: 'NOT_CANCELLABLE_AT_WAREHOUSE', handoverReason: null },
    group: 'warehouse',
  },
  {
    id: 'already-shipped',
    title: 'Already fulfilled in Shopify',
    summary: 'Shopify already marks the order as fulfilled. The action stops at the first read without calling the warehouse or issuing a refund.',
    order: cloneOrder({ fulfillmentStatus: 'FULFILLED' }),
    warehouse: {
      orderId: 9001,
      shipments: [
        {
          id: 7001,
          status: 'Completed',
          statusDetails: ['Picked', 'Packed'],
          skus: ['NW-JKT-M', 'NW-CAP-OS'],
        },
      ],
    },
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [],
    expect: { outcome: 'NOT_CANCELLABLE_SHIPPED', handoverReason: null },
    group: 'basics',
  },
  {
    id: 'shopify-refuses',
    title: 'Shopify refuses due to pending authorization',
    summary: 'Shopify rejects orderCancel because an authorization is still pending. The warehouse hold stays in place so nothing ships while the team reviews.',
    order: cloneOrder({
      financialStatus: 'AUTHORIZED',
      hasPendingAuthorization: true,
    }),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [],
    expect: { outcome: 'HANDED_OVER', handoverReason: 'SHOPIFY_CANCEL_FAILED' },
    group: 'shopify',
  },
  {
    id: 'cancel-job-fails',
    title: 'Shopify cancel job fails asynchronously',
    summary: 'Shopify accepts orderCancel initially, then its background job ends in FAILED. The action polls the job, keeps the warehouse hold, and hands over accurately.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [{ target: 'shopify.orderCancel', kind: 'job_failed', times: 1 }],
    expect: { outcome: 'HANDED_OVER', handoverReason: 'SHOPIFY_CANCEL_FAILED' },
    group: 'shopify',
  },
  {
    id: 'lost-cancel-response',
    title: 'Shopify cancel response times out after commit',
    summary: 'Shopify cancels the order, then the HTTP response times out. The action reads Shopify state first, confirms the cancellation, and never sends a second cancel.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [{ target: 'shopify.orderCancel', kind: 'error_after_effect', times: 1 }],
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'shopify',
  },
  {
    id: 'refund-failed-repaired',
    title: 'Initial refund fails and is repaired',
    summary: 'Shopify cancels the order, but the automatic refund transaction fails. The action detects the failure and sends an idempotent repair refund.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [{ target: 'shopify.orderCancel', kind: 'refund_failed', times: 1 }],
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'refund',
  },
  {
    id: 'refund-fails-twice',
    title: 'Refund fails on cancel and repair',
    summary: 'Both the initial refund and the idempotent repair attempts fail at the payment gateway. The warehouse order is still cancelled, and the team is told the exact amount to refund.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [
      { target: 'shopify.orderCancel', kind: 'refund_failed', times: 1 },
      { target: 'shopify.refundCreate', kind: 'refund_failed', times: 2 },
    ],
    expect: { outcome: 'HANDED_OVER', handoverReason: 'REFUND_FAILED' },
    group: 'refund',
  },
  {
    id: 'refund-timeout-retried',
    title: 'Repair refund times out after commit',
    summary: 'The initial refund fails, then the repair refund succeeds in Shopify before timing out. Retrying with the same idempotency key returns the original refund with no double charge.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [
      { target: 'shopify.orderCancel', kind: 'refund_failed', times: 1 },
      { target: 'shopify.refundCreate', kind: 'error_after_effect', times: 1 },
    ],
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'refund',
  },
  {
    id: 'warehouse-partial',
    title: 'Warehouse cancels only one of two shipments',
    summary: 'ShipBob cancels the first shipment and fails on the second. Because both shipments were placed on hold first, the remaining package stays on hold and is named in the handover note.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('two-shipments'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [{ target: 'warehouse.cancel', kind: 'partial', times: 1 }],
    expect: { outcome: 'HANDED_OVER', handoverReason: 'WAREHOUSE_PARTIAL_CANCEL' },
    group: 'warehouse',
  },
  {
    id: 'warehouse-down',
    title: 'Warehouse cancel endpoint returns 503',
    summary: 'ShipBob is unavailable when the final warehouse cancel runs. The shipment remains safely on hold while the team receives one note naming the held shipment.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [{ target: 'warehouse.cancel', kind: 'error_before_effect', times: 3 }],
    expect: { outcome: 'HANDED_OVER', handoverReason: 'WAREHOUSE_CANCEL_FAILED' },
    group: 'warehouse',
  },
  {
    id: 'slow-cancel-job',
    title: 'Shopify cancel job runs past response budget',
    summary: 'Shopify takes 20 seconds to complete the cancel job. The action replies IN_PROGRESS within 8 seconds, finishes in the background, and returns the final confirmation on follow up.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [{ target: 'shopify.orderCancel', kind: 'job_slow', times: 1 }],
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'shopify',
  },
  {
    id: 'asks-twice',
    title: 'Duplicate concurrent request for same order',
    summary: 'AI Agent sends two identical cancel requests at the exact same moment. The single flight lock runs the cancel once and answers IN_PROGRESS to the duplicate.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [{ target: null, kind: 'duplicate_call', times: 1 }],
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'concurrency',
  },
  {
    id: 'over-cap',
    title: 'Order total exceeds automated refund cap',
    summary: 'The order total is 520.00 USD, above the merchant cap of 400.00 USD. The action makes no changes and hands the ticket over for human approval.',
    order: cloneOrder({
      total: { amount: '520.00', currency: 'USD' },
      lineItems: [
        {
          sku: 'NW-TENT-2P',
          title: 'Northwind Alpine Two Person Tent',
          quantity: 1,
          price: { amount: '520.00', currency: 'USD' },
        },
      ],
    }),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [],
    policy: { refundCap: { amount: '400.00', currency: 'USD' } },
    expect: { outcome: 'HANDED_OVER', handoverReason: 'REFUND_CAP' },
    group: 'policy',
  },
  {
    id: 'email-mismatch',
    title: 'Ticket email does not match order',
    summary: 'The customer email on the ticket does not match the email on the Shopify order. The action stops without changing anything and hands over to the team.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ticketId: 51842, customerEmail: 'other.shopper@example.com' },
    request: cloneRequest({ customer_email: 'other.shopper@example.com' }),
    faults: [],
    expect: { outcome: 'HANDED_OVER', handoverReason: 'IDENTITY_MISMATCH' },
    group: 'policy',
  },
  {
    id: 'gorgias-throttled',
    title: 'Gorgias rate limits note writes twice',
    summary: 'Gorgias responds with HTTP 429 twice when posting the internal note. The action waits for Retry-After and writes exactly one note.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [{ target: 'gorgias.addNote', kind: 'throttled', times: 2 }],
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'gorgias',
  },
  {
    id: 'gorgias-down',
    title: 'Gorgias returns 503 past response budget',
    summary: 'Gorgias fails six times while posting the internal note. The shopper gets their cancellation confirmation within the budget while the note retries and lands in the background.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [{ target: 'gorgias.addNote', kind: 'error_before_effect', times: 6 }],
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'gorgias',
  },
  {
    id: 'no-warehouse',
    title: 'Store ships without a connected warehouse',
    summary: 'No warehouse integration is configured for this order. The action skips warehouse steps and completes the Shopify cancellation and refund cleanly.',
    order: cloneOrder(),
    warehouse: null,
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [],
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'basics',
  },
  {
    id: 'shipbob-rate-limited',
    title: 'ShipBob rate limits the hold call',
    summary: 'ShipBob returns HTTP 429 with x-retry-after on the hold request. The action waits, retries the hold, and completes the cancellation cleanly.',
    order: cloneOrder(),
    warehouse: cloneWarehouse('one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [{ target: 'warehouse.hold', kind: 'throttled', times: 1 }],
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'warehouse',
  },
  {
    id: 'warehouse-exception',
    title: 'Warehouse shipment is in Exception status',
    summary: 'ShipBob reports an exception on the shipment. The action stops before changing Shopify and hands the ticket over to the team.',
    order: cloneOrder(),
    warehouse: {
      orderId: 9001,
      shipments: [
        {
          id: 7001,
          status: 'Exception',
          statusDetails: ['Address validation required'],
          skus: ['NW-JKT-M', 'NW-CAP-OS'],
        },
      ],
    },
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: [],
    expect: { outcome: 'HANDED_OVER', handoverReason: 'WAREHOUSE_EXCEPTION' },
    group: 'warehouse',
  },
];

export function getScenarioById(id: string): Scenario | undefined {
  return SCENARIOS.find((s) => s.id === id);
}

export interface CustomScenarioOptions {
  twoShipments?: boolean;
  gateway?: 'shopify_payments' | 'paypal';
  noWarehouse?: boolean;
  policy?: Partial<MerchantPolicy>;
  id?: string;
  title?: string;
  summary?: string;
}

/**
 * Helper for the interactive "Break any step" lab UI and ad hoc tests.
 */
export function buildCustomScenario(
  faults: FaultSpec[],
  opts: CustomScenarioOptions = {},
): Scenario {
  return {
    id: opts.id ?? 'custom-plan',
    title: opts.title ?? 'Custom fault plan',
    summary: opts.summary ?? 'Runs the cancel action against a custom list of injected faults.',
    order: cloneOrder(opts.gateway ? { gateway: opts.gateway } : {}),
    warehouse: opts.noWarehouse
      ? null
      : cloneWarehouse(opts.twoShipments ? 'two-shipments' : 'one-shipment'),
    ticket: { ...BASE_TICKET },
    request: cloneRequest(),
    faults: faults.map((f) => ({ ...f })),
    policy: opts.policy,
    expect: { outcome: 'CANCELLED_REFUNDED', handoverReason: null },
    group: 'basics',
  };
}
