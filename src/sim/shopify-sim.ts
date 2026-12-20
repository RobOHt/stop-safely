import type {
  FaultKind,
  HttpRequest,
  HttpResponse,
  Money,
  OrderFixture,
  ShopifyCancelJobStatus,
  ShopifyCancelReason,
  ShopifyFinancialStatus,
  ShopifyFulfillmentStatus,
  ShopifyTransactionKind,
  ShopifyTransactionStatus,
  SystemsSnapshot,
} from '../core/types';
import type { VirtualClock } from './clock';
import { formatCents, parseCents } from './money';
import type { Prng } from './prng';

export interface SimHandleResult {
  response: HttpResponse;
  effectApplied: boolean;
}

interface InternalTransaction {
  id: string;
  kind: ShopifyTransactionKind;
  status: ShopifyTransactionStatus;
  amount: Money;
  gateway: string;
  errorCode: string | null;
}

interface InternalRefund {
  id: string;
  createdAt: string;
  totalRefunded: Money;
  transactions: InternalTransaction[];
}

interface InternalCancelJob {
  id: string;
  jobId: string;
  done: boolean;
  status: ShopifyCancelJobStatus;
  errors: { code: string; field: string[] | null; message: string }[];
}

interface InternalOrder {
  id: string;
  legacyResourceId: string;
  name: string;
  email: string | null;
  createdAt: string;
  cancelledAt: string | null;
  cancelReason: ShopifyCancelReason | null;
  financialStatus: ShopifyFinancialStatus;
  fulfillmentStatus: ShopifyFulfillmentStatus;
  total: Money;
  totalRefunded: Money;
  gateway: 'shopify_payments' | 'paypal';
  hasPendingAuthorization: boolean;
  transactions: InternalTransaction[];
  refunds: InternalRefund[];
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function moneyBag(money: Money) {
  return {
    shopMoney: {
      amount: money.amount,
      currencyCode: money.currency,
    },
  };
}

function wireTransaction(tx: InternalTransaction) {
  return {
    id: tx.id,
    kind: tx.kind,
    status: tx.status,
    amountSet: moneyBag(tx.amount),
    gateway: tx.gateway,
    errorCode: tx.errorCode,
  };
}

function wireRefund(refund: InternalRefund) {
  return {
    id: refund.id,
    createdAt: refund.createdAt,
    totalRefundedSet: moneyBag(refund.totalRefunded),
    transactions: {
      nodes: refund.transactions.map(wireTransaction),
    },
  };
}

function costExtension(requestedQueryCost: number, throttled = false) {
  return {
    cost: {
      requestedQueryCost,
      actualQueryCost: throttled ? null : requestedQueryCost,
      throttleStatus: {
        maximumAvailable: 2000,
        currentlyAvailable: throttled ? 0 : 1990,
        restoreRate: 100,
      },
    },
  };
}

function jsonResponse(status: number, payload: unknown, headers: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  };
}

export interface ShopifySimulator {
  handle(req: HttpRequest, fault: FaultKind | null): SimHandleResult;
  snapshot(): SystemsSnapshot['shopify'];
}

export function createShopifySimulator(
  fixture: OrderFixture,
  clock: VirtualClock,
  prng: Prng,
): ShopifySimulator {
  let nextTxSeq = 1;
  let nextRefundSeq = 1;
  let nextJobSeq = 1;

  const initialTransactions: InternalTransaction[] = [
    fixture.hasPendingAuthorization
      ? {
          id: `gid://shopify/OrderTransaction/${nextTxSeq++}`,
          kind: 'AUTHORIZATION',
          status: 'SUCCESS',
          amount: { ...fixture.total },
          gateway: fixture.gateway,
          errorCode: null,
        }
      : {
          id: `gid://shopify/OrderTransaction/${nextTxSeq++}`,
          kind: 'SALE',
          status: 'SUCCESS',
          amount: { ...fixture.total },
          gateway: fixture.gateway,
          errorCode: null,
        },
  ];

  const initialRefunds: InternalRefund[] = [];
  let initialRefundedCents = 0;

  if (fixture.cancelledAt !== null && fixture.financialStatus === 'REFUNDED') {
    const refundTx: InternalTransaction = {
      id: `gid://shopify/OrderTransaction/${nextTxSeq++}`,
      kind: 'REFUND',
      status: 'SUCCESS',
      amount: { ...fixture.total },
      gateway: fixture.gateway,
      errorCode: null,
    };
    initialTransactions.push(refundTx);
    initialRefunds.push({
      id: `gid://shopify/Refund/${nextRefundSeq++}`,
      createdAt: fixture.cancelledAt,
      totalRefunded: { ...fixture.total },
      transactions: [refundTx],
    });
    initialRefundedCents = parseCents(fixture.total.amount);
  }

  const order: InternalOrder = {
    id: `gid://shopify/Order/${fixture.legacyId}`,
    legacyResourceId: fixture.legacyId,
    name: fixture.name,
    email: fixture.email,
    createdAt: fixture.createdAt,
    cancelledAt: fixture.cancelledAt,
    cancelReason: fixture.cancelledAt ? 'CUSTOMER' : null,
    financialStatus: fixture.financialStatus,
    fulfillmentStatus: fixture.fulfillmentStatus,
    total: { ...fixture.total },
    totalRefunded: {
      amount: formatCents(initialRefundedCents),
      currency: fixture.total.currency,
    },
    gateway: fixture.gateway,
    hasPendingAuthorization: fixture.hasPendingAuthorization,
    transactions: initialTransactions,
    refunds: initialRefunds,
  };

  const jobs = new Map<string, InternalCancelJob>();
  const idempotencyStore = new Map<string, { fingerprint: string; payload: { refund: ReturnType<typeof wireRefund>; userErrors: [] } }>();

  function resolveRefundStatus(fault: FaultKind | null): ShopifyTransactionStatus {
    if (fault === 'refund_pending') return 'PENDING';
    if (fault === 'refund_failed') return 'FAILURE';
    return order.gateway === 'paypal' ? 'PENDING' : 'SUCCESS';
  }

  function recordRefund(amount: Money, status: ShopifyTransactionStatus): InternalRefund {
    const refundTx: InternalTransaction = {
      id: `gid://shopify/OrderTransaction/${nextTxSeq++}`,
      kind: 'REFUND',
      status,
      amount: { ...amount },
      gateway: order.gateway,
      errorCode: status === 'FAILURE' ? 'PROCESSING_ERROR' : null,
    };
    order.transactions.push(refundTx);

    const refund: InternalRefund = {
      id: `gid://shopify/Refund/${nextRefundSeq++}`,
      createdAt: new Date(clock.now()).toISOString(),
      totalRefunded: { ...amount },
      transactions: [refundTx],
    };
    order.refunds.push(refund);

    if (status === 'SUCCESS') {
      const nextRefunded = parseCents(order.totalRefunded.amount) + parseCents(amount.amount);
      order.totalRefunded = {
        amount: formatCents(nextRefunded),
        currency: order.total.currency,
      };
      const totalCents = parseCents(order.total.amount);
      order.financialStatus = nextRefunded >= totalCents ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
    }

    return refund;
  }

  function buildWireOrder() {
    return {
      id: order.id,
      legacyResourceId: order.legacyResourceId,
      name: order.name,
      email: order.email,
      createdAt: order.createdAt,
      cancelledAt: order.cancelledAt,
      cancelReason: order.cancelReason,
      displayFinancialStatus: order.financialStatus,
      displayFulfillmentStatus: order.fulfillmentStatus,
      totalPriceSet: moneyBag(order.total),
      totalRefundedSet: moneyBag(order.totalRefunded),
      transactions: order.transactions.map(wireTransaction),
      refunds: order.refunds.map(wireRefund),
    };
  }

  function handle(req: HttpRequest, fault: FaultKind | null): SimHandleResult {
    if (fault === 'error_before_effect') {
      return {
        response: jsonResponse(503, { errors: 'Service Unavailable' }),
        effectApplied: false,
      };
    }

    if (fault === 'throttled') {
      return {
        response: jsonResponse(200, {
          errors: [
            {
              message: 'Throttled',
              extensions: {
                code: 'THROTTLED',
                documentation: 'https://shopify.dev/api/usage/rate-limits',
              },
            },
          ],
          extensions: costExtension(10, true),
        }),
        effectApplied: false,
      };
    }

    let parsedBody: { operationName?: string; query?: string; variables?: Record<string, unknown> };
    try {
      parsedBody = JSON.parse(req.body ?? '{}') as {
        operationName?: string;
        query?: string;
        variables?: Record<string, unknown>;
      };
    } catch {
      return {
        response: jsonResponse(400, { errors: [{ message: 'Invalid JSON request body' }] }),
        effectApplied: false,
      };
    }

    const opName = parsedBody.operationName ?? inferOperationName(parsedBody.query ?? '');
    const variables = parsedBody.variables ?? {};

    switch (opName) {
      case 'GetOrder': {
        const requestedId = String(variables.id ?? '');
        const matched = requestedId === order.id ? buildWireOrder() : null;
        return {
          response: jsonResponse(200, {
            data: { order: matched },
            extensions: costExtension(6),
          }),
          effectApplied: true,
        };
      }

      case 'OrderCancel': {
        if (fault === 'rejected') {
          return {
            response: jsonResponse(200, {
              data: {
                orderCancel: {
                  job: null,
                  jobResult: null,
                  orderCancelUserErrors: [
                    {
                      code: 'INVALID',
                      field: ['orderId'],
                      message: 'Order cannot be cancelled right now.',
                    },
                  ],
                },
              },
              extensions: costExtension(10),
            }),
            effectApplied: false,
          };
        }

        const requestedId = String(variables.orderId ?? '');
        if (requestedId !== order.id) {
          return {
            response: jsonResponse(200, {
              data: {
                orderCancel: {
                  job: null,
                  jobResult: null,
                  orderCancelUserErrors: [
                    {
                      code: 'NOT_FOUND',
                      field: ['orderId'],
                      message: 'Order not found.',
                    },
                  ],
                },
              },
              extensions: costExtension(10),
            }),
            effectApplied: false,
          };
        }

        if (order.hasPendingAuthorization) {
          return {
            response: jsonResponse(200, {
              data: {
                orderCancel: {
                  job: null,
                  jobResult: null,
                  orderCancelUserErrors: [
                    {
                      code: 'INVALID',
                      field: ['orderId'],
                      message: 'Cannot cancel an order with pending payment authorizations.',
                    },
                  ],
                },
              },
              extensions: costExtension(10),
            }),
            effectApplied: false,
          };
        }

        if (order.cancelledAt !== null) {
          return {
            response: jsonResponse(200, {
              data: {
                orderCancel: {
                  job: null,
                  jobResult: null,
                  orderCancelUserErrors: [
                    {
                      code: 'INVALID',
                      field: ['orderId'],
                      message: 'Order has already been canceled.',
                    },
                  ],
                },
              },
              extensions: costExtension(10),
            }),
            effectApplied: false,
          };
        }

        const seq = nextJobSeq++;
        const job: InternalCancelJob = {
          id: `gid://shopify/OrderCancelJobResult/${seq}`,
          jobId: `gid://shopify/Job/${seq}`,
          done: false,
          status: 'STARTED',
          errors: [],
        };
        jobs.set(job.id, job);
        jobs.set(job.jobId, job);

        const jobDelayMs = fault === 'job_slow' ? 20000 : prng.nextInt(1200, 2800);
        const reason = (variables.reason as ShopifyCancelReason | undefined) ?? 'CUSTOMER';
        const refundMethod = variables.refundMethod as { originalPaymentMethodsRefund?: boolean } | undefined;
        const shouldRefund = refundMethod ? refundMethod.originalPaymentMethodsRefund !== false : true;

        clock.schedule(jobDelayMs, () => {
          if (fault === 'job_failed') {
            job.done = true;
            job.status = 'FAILED';
            job.errors = [
              {
                code: 'INTERNAL_ERROR',
                field: null,
                message: 'Order cancellation job failed.',
              },
            ];
            return;
          }

          job.done = true;
          job.status = 'SUCCEEDED';
          job.errors = [];

          if (order.cancelledAt === null) {
            order.cancelledAt = new Date(clock.now()).toISOString();
            order.cancelReason = reason;
            if (shouldRefund) {
              const remainingCents = Math.max(
                0,
                parseCents(order.total.amount) - parseCents(order.totalRefunded.amount),
              );
              if (remainingCents > 0) {
                const refundStatus = resolveRefundStatus(fault);
                recordRefund(
                  { amount: formatCents(remainingCents), currency: order.total.currency },
                  refundStatus,
                );
              }
            }
          }
        });

        return {
          response: jsonResponse(200, {
            data: {
              orderCancel: {
                job: { id: job.jobId, done: false },
                jobResult: {
                  id: job.id,
                  done: false,
                  status: 'STARTED',
                  errors: [],
                },
                orderCancelUserErrors: [],
              },
            },
            extensions: costExtension(10),
          }),
          effectApplied: fault !== 'job_failed',
        };
      }

      case 'GetCancelJob': {
        const id = String(variables.id ?? '');
        const job = jobs.get(id) ?? null;
        return {
          response: jsonResponse(200, {
            data: {
              node: job
                ? {
                    id: job.id,
                    done: job.done,
                    status: job.status,
                    errors: job.errors,
                  }
                : null,
            },
            extensions: costExtension(2),
          }),
          effectApplied: true,
        };
      }

      case 'RefundCreate': {
        if (fault === 'rejected') {
          return {
            response: jsonResponse(200, {
              data: {
                refundCreate: {
                  refund: null,
                  userErrors: [
                    {
                      field: ['input'],
                      message: 'Refund rejected by payment gateway.',
                    },
                  ],
                },
              },
              extensions: costExtension(10),
            }),
            effectApplied: false,
          };
        }

        const idempotencyKey = typeof variables.idempotencyKey === 'string' ? variables.idempotencyKey : '';
        const input = (variables.input ?? {}) as {
          orderId?: string;
          currency?: string;
          note?: string;
          notify?: boolean;
          transactions?: { amount?: string; gateway?: string; kind?: string; orderId?: string; parentId?: string }[];
        };
        const fingerprint = canonicalJson(input);

        if (idempotencyKey) {
          const cached = idempotencyStore.get(idempotencyKey);
          if (cached) {
            if (cached.fingerprint !== fingerprint) {
              return {
                response: jsonResponse(200, {
                  errors: [
                    {
                      message: 'Idempotency key has already been used with different parameters.',
                      extensions: { code: 'IDEMPOTENCY_KEY_PARAMETER_MISMATCH' },
                    },
                  ],
                  extensions: costExtension(10),
                }),
                effectApplied: false,
              };
            }
            return {
              response: jsonResponse(200, {
                data: {
                  refundCreate: cached.payload,
                },
                extensions: costExtension(10),
              }),
              effectApplied: false,
            };
          }
        }

        if (String(input.orderId ?? '') !== order.id) {
          return {
            response: jsonResponse(200, {
              data: {
                refundCreate: {
                  refund: null,
                  userErrors: [
                    {
                      field: ['input', 'orderId'],
                      message: 'Order not found.',
                    },
                  ],
                },
              },
              extensions: costExtension(10),
            }),
            effectApplied: false,
          };
        }

        const requestedAmount =
          input.transactions?.[0]?.amount ??
          formatCents(Math.max(0, parseCents(order.total.amount) - parseCents(order.totalRefunded.amount)));
        const currency = input.currency ?? order.total.currency;
        const refundStatus = resolveRefundStatus(fault);
        const created = recordRefund({ amount: requestedAmount, currency }, refundStatus);
        const payload = {
          refund: wireRefund(created),
          userErrors: [] as [],
        };

        if (idempotencyKey) {
          idempotencyStore.set(idempotencyKey, { fingerprint, payload });
        }

        return {
          response: jsonResponse(200, {
            data: { refundCreate: payload },
            extensions: costExtension(10),
          }),
          effectApplied: true,
        };
      }

      default:
        return {
          response: jsonResponse(400, {
            errors: [{ message: `Unsupported Shopify operation: ${opName}` }],
          }),
          effectApplied: false,
        };
    }
  }

  function snapshot(): SystemsSnapshot['shopify'] {
    let refundedOrPendingCents = 0;
    const refunds = order.refunds.map((refund) => {
      const firstTx = refund.transactions[0];
      const status: ShopifyTransactionStatus = firstTx?.status ?? 'UNKNOWN';
      for (const tx of refund.transactions) {
        if (tx.status === 'SUCCESS' || tx.status === 'PENDING') {
          refundedOrPendingCents += parseCents(tx.amount.amount);
        }
      }
      return {
        id: refund.id,
        amount: { ...refund.totalRefunded },
        status,
      };
    });

    return {
      cancelled: order.cancelledAt !== null,
      financialStatus: order.financialStatus,
      fulfillmentStatus: order.fulfillmentStatus,
      refunds,
      refundedOrPending: {
        amount: formatCents(refundedOrPendingCents),
        currency: order.total.currency,
      },
    };
  }

  return { handle, snapshot };
}

function inferOperationName(query: string): string {
  const match = /\b(?:query|mutation)\s+([A-Za-z0-9_]+)/.exec(query);
  return match?.[1] ?? 'Unknown';
}
