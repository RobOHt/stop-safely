import {
  PortError,
  TransportError,
  type CallTarget,
  type Money,
  type ShopifyCancelJobStatus,
  type ShopifyCancelReason,
  type ShopifyFinancialStatus,
  type ShopifyFulfillmentStatus,
  type ShopifyOrderView,
  type ShopifyPort,
  type ShopifyRefundView,
  type ShopifyTransactionKind,
  type ShopifyTransactionStatus,
  type ShopifyTransactionView,
  type Transport,
} from '../core/types';
import { getHeader, parseRetryAfterMs } from './transport';

export const SHOPIFY_API_VERSION = '2026-10';

export const SHOPIFY_OPERATIONS = {
  GetOrder: `query GetOrder($id: ID!) {
  order(id: $id) {
    id
    legacyResourceId
    name
    email
    createdAt
    cancelledAt
    cancelReason
    displayFinancialStatus
    displayFulfillmentStatus
    totalPriceSet {
      shopMoney {
        amount
        currencyCode
      }
    }
    totalRefundedSet {
      shopMoney {
        amount
        currencyCode
      }
    }
    transactions(first: 20) {
      id
      kind
      status
      amountSet {
        shopMoney {
          amount
          currencyCode
        }
      }
      gateway
      errorCode
    }
    refunds(first: 20) {
      id
      createdAt
      totalRefundedSet {
        shopMoney {
          amount
          currencyCode
        }
      }
      transactions(first: 20) {
        nodes {
          id
          kind
          status
          amountSet {
            shopMoney {
              amount
              currencyCode
            }
          }
          gateway
          errorCode
        }
      }
    }
  }
}`,
  OrderCancel: `mutation OrderCancel(
  $orderId: ID!
  $reason: OrderCancelReason!
  $restock: Boolean!
  $refundMethod: OrderCancelRefundMethodInput
  $notifyCustomer: Boolean
  $staffNote: String
) {
  orderCancel(
    orderId: $orderId
    reason: $reason
    restock: $restock
    refundMethod: $refundMethod
    notifyCustomer: $notifyCustomer
    staffNote: $staffNote
  ) {
    job {
      id
      done
    }
    jobResult {
      id
      done
      status
      errors {
        code
        field
        message
      }
    }
    orderCancelUserErrors {
      code
      field
      message
    }
  }
}`,
  GetCancelJob: `query GetCancelJob($id: ID!) {
  node(id: $id) {
    ... on OrderCancelJobResult {
      id
      done
      status
      errors {
        code
        field
        message
      }
    }
  }
}`,
  RefundCreate: `mutation RefundCreate($input: RefundInput!, $idempotencyKey: String!) {
  refundCreate(input: $input) @idempotent(key: $idempotencyKey) {
    refund {
      id
      createdAt
      totalRefundedSet {
        shopMoney {
          amount
          currencyCode
        }
      }
      transactions(first: 20) {
        nodes {
          id
          kind
          status
          amountSet {
            shopMoney {
              amount
              currencyCode
            }
          }
          gateway
          errorCode
        }
      }
    }
    userErrors {
      field
      message
    }
  }
}`,
} as const;

export type ShopifyOperationName = keyof typeof SHOPIFY_OPERATIONS;

export interface ShopifyPortConfig {
  shopDomain: string;
  accessToken: string;
  apiVersion?: string;
}

interface WireMoneyV2 {
  amount: string;
  currencyCode: string;
}

interface WireMoneyBag {
  shopMoney: WireMoneyV2;
}

interface WireTransaction {
  id: string;
  kind: ShopifyTransactionKind;
  status: ShopifyTransactionStatus;
  amountSet: WireMoneyBag;
  gateway: string | null;
  errorCode: string | null;
}

interface WireRefund {
  id: string;
  createdAt: string | null;
  totalRefundedSet: WireMoneyBag;
  transactions: {
    nodes: WireTransaction[];
  };
}

interface WireOrder {
  id: string;
  legacyResourceId: string;
  name: string;
  email: string | null;
  createdAt: string;
  cancelledAt: string | null;
  cancelReason: ShopifyCancelReason | null;
  displayFinancialStatus: ShopifyFinancialStatus | null;
  displayFulfillmentStatus: ShopifyFulfillmentStatus;
  totalPriceSet: WireMoneyBag;
  totalRefundedSet: WireMoneyBag;
  transactions: WireTransaction[];
  refunds: WireRefund[];
}

interface WireOrderCancelUserError {
  code: string | null;
  field: string[] | null;
  message: string;
}

interface WireUserError {
  field: string[] | null;
  message: string;
}

interface WireGraphQLError {
  message: string;
  extensions?: {
    code?: string;
  };
}

interface WireGraphQLResponse<TData> {
  data?: TData;
  errors?: WireGraphQLError[];
  extensions?: {
    cost?: {
      requestedQueryCost?: number;
      throttleStatus?: {
        currentlyAvailable?: number;
        restoreRate?: number;
      };
    };
  };
}

export function normalizeOrderGid(orderId: string): string {
  const trimmed = orderId.trim();
  if (trimmed.startsWith('gid://shopify/Order/')) {
    return trimmed;
  }
  return `gid://shopify/Order/${trimmed}`;
}

function mapMoney(bag: WireMoneyBag): Money {
  return {
    amount: String(bag.shopMoney.amount),
    currency: String(bag.shopMoney.currencyCode),
  };
}

function mapTransaction(tx: WireTransaction): ShopifyTransactionView {
  return {
    id: tx.id,
    kind: tx.kind,
    status: tx.status,
    amount: mapMoney(tx.amountSet),
    gateway: tx.gateway ?? '',
    errorCode: tx.errorCode ?? null,
  };
}

function mapRefund(refund: WireRefund): ShopifyRefundView {
  return {
    id: refund.id,
    createdAt: refund.createdAt ?? '',
    totalRefunded: mapMoney(refund.totalRefundedSet),
    transactions: (refund.transactions?.nodes ?? []).map(mapTransaction),
  };
}

function computeThrottleRetryMs(
  headers: Record<string, string>,
  extensions?: WireGraphQLResponse<unknown>['extensions'],
): number {
  const retryHeader = getHeader(headers, 'retry-after');
  if (retryHeader) {
    return parseRetryAfterMs(retryHeader, 1000);
  }
  const cost = extensions?.cost;
  const throttle = cost?.throttleStatus;
  if (
    cost?.requestedQueryCost !== undefined &&
    throttle?.currentlyAvailable !== undefined &&
    throttle?.restoreRate !== undefined &&
    throttle.restoreRate > 0
  ) {
    const deficit = Math.max(0, cost.requestedQueryCost - throttle.currentlyAvailable);
    const ms = Math.ceil((deficit / throttle.restoreRate) * 1000);
    return Math.max(500, ms);
  }
  return 1000;
}

export function createShopifyPort(config: ShopifyPortConfig, transport: Transport): ShopifyPort {
  const apiVersion = config.apiVersion ?? SHOPIFY_API_VERSION;
  const url = `https://${config.shopDomain}/admin/api/${apiVersion}/graphql.json`;

  // Remember the original sale/capture transaction seen during getOrder so refundCreate can attach parentId/gateway
  // without issuing a second HTTP call.
  const paymentContextByOrder = new Map<string, { gateway: string; parentId?: string }>();

  async function executeGraphQL<TData>(
    target: CallTarget,
    operationName: ShopifyOperationName,
    variables: Record<string, unknown>,
    isMutation: boolean,
  ): Promise<TData> {
    let response;
    try {
      response = await transport({
        target,
        method: 'POST',
        url,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Shopify-Access-Token': config.accessToken,
        },
        body: JSON.stringify({
          operationName,
          query: SHOPIFY_OPERATIONS[operationName],
          variables,
        }),
      });
    } catch (err) {
      if (err instanceof TransportError) {
        if (err.kind === 'timeout') {
          throw new PortError(
            'shopify',
            target,
            isMutation ? 'unknown_effect' : 'transient',
            err.message,
          );
        }
        throw new PortError('shopify', target, 'transient', err.message);
      }
      throw new PortError(
        'shopify',
        target,
        isMutation ? 'unknown_effect' : 'transient',
        err instanceof Error ? err.message : String(err),
      );
    }

    if (response.status === 401 || response.status === 403) {
      throw new PortError('shopify', target, 'auth', `Shopify authentication failed (${response.status})`, {
        httpStatus: response.status,
      });
    }

    if (response.status === 429) {
      throw new PortError('shopify', target, 'throttled', 'Shopify rate limit exceeded (HTTP 429)', {
        httpStatus: 429,
        retryAfterMs: computeThrottleRetryMs(response.headers),
        code: 'THROTTLED',
      });
    }

    if (response.status === 404) {
      throw new PortError('shopify', target, 'not_found', 'Shopify endpoint or resource not found', {
        httpStatus: 404,
      });
    }

    if (response.status >= 500) {
      throw new PortError(
        'shopify',
        target,
        isMutation ? 'unknown_effect' : 'transient',
        `Shopify server error (HTTP ${response.status})`,
        { httpStatus: response.status },
      );
    }

    if (response.status < 200 || response.status >= 300) {
      throw new PortError('shopify', target, 'rejected', `Shopify request rejected (HTTP ${response.status})`, {
        httpStatus: response.status,
      });
    }

    let parsed: WireGraphQLResponse<TData>;
    try {
      parsed = JSON.parse(response.body) as WireGraphQLResponse<TData>;
    } catch {
      throw new PortError(
        'shopify',
        target,
        isMutation ? 'unknown_effect' : 'transient',
        'Shopify returned invalid JSON',
        { httpStatus: response.status },
      );
    }

    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const throttledError = parsed.errors.find((e) => e.extensions?.code === 'THROTTLED');
      if (throttledError) {
        throw new PortError('shopify', target, 'throttled', throttledError.message || 'Shopify throttled request', {
          httpStatus: response.status,
          retryAfterMs: computeThrottleRetryMs(response.headers, parsed.extensions),
          code: 'THROTTLED',
        });
      }

      const first = parsed.errors[0]!;
      const code = first.extensions?.code;
      if (code === 'ACCESS_DENIED') {
        throw new PortError('shopify', target, 'auth', first.message, {
          httpStatus: response.status,
          code,
        });
      }
      if (code === 'INTERNAL_SERVER_ERROR') {
        throw new PortError('shopify', target, isMutation ? 'unknown_effect' : 'transient', first.message, {
          httpStatus: response.status,
          code,
        });
      }
      throw new PortError('shopify', target, 'rejected', first.message || 'Shopify GraphQL error', {
        httpStatus: response.status,
        code,
      });
    }

    if (parsed.data === undefined) {
      throw new PortError(
        'shopify',
        target,
        isMutation ? 'unknown_effect' : 'transient',
        'Shopify response missing data field',
        { httpStatus: response.status },
      );
    }

    return parsed.data;
  }

  return {
    async getOrder(orderId: string): Promise<ShopifyOrderView> {
      const gid = normalizeOrderGid(orderId);
      const data = await executeGraphQL<{ order: WireOrder | null }>(
        'shopify.getOrder',
        'GetOrder',
        { id: gid },
        false,
      );

      if (!data.order) {
        throw new PortError('shopify', 'shopify.getOrder', 'not_found', `Order ${gid} not found`, {
          code: 'NOT_FOUND',
        });
      }

      const order = data.order;
      const transactions = (order.transactions ?? []).map(mapTransaction);
      const hasAuth = transactions.some(
        (t) => t.kind === 'AUTHORIZATION' && (t.status === 'SUCCESS' || t.status === 'PENDING'),
      );
      const hasCaptureOrVoid = transactions.some(
        (t) => (t.kind === 'CAPTURE' || t.kind === 'VOID') && t.status === 'SUCCESS',
      );
      const hasPendingAuthorization = hasAuth && !hasCaptureOrVoid;

      const parentTx = transactions.find(
        (t) => (t.kind === 'SALE' || t.kind === 'CAPTURE') && t.status === 'SUCCESS',
      );
      if (parentTx) {
        paymentContextByOrder.set(order.id, {
          gateway: parentTx.gateway || 'shopify_payments',
          parentId: parentTx.id,
        });
      }

      return {
        id: order.id,
        legacyId: String(order.legacyResourceId),
        name: order.name,
        email: order.email,
        createdAt: order.createdAt,
        cancelledAt: order.cancelledAt,
        cancelReason: order.cancelReason,
        financialStatus: order.displayFinancialStatus ?? 'PENDING',
        fulfillmentStatus: order.displayFulfillmentStatus,
        total: mapMoney(order.totalPriceSet),
        totalRefunded: mapMoney(order.totalRefundedSet),
        refunds: (order.refunds ?? []).map(mapRefund),
        hasPendingAuthorization,
      };
    },

    async cancelOrder(input): Promise<{ jobId: string }> {
      const gid = normalizeOrderGid(input.orderId);
      const data = await executeGraphQL<{
        orderCancel: {
          job: { id: string; done: boolean } | null;
          jobResult: {
            id: string;
            done: boolean;
            status: ShopifyCancelJobStatus;
            errors: WireOrderCancelUserError[];
          } | null;
          orderCancelUserErrors: WireOrderCancelUserError[];
        };
      }>(
        'shopify.orderCancel',
        'OrderCancel',
        {
          orderId: gid,
          reason: input.reason,
          restock: input.restock,
          refundMethod: { originalPaymentMethodsRefund: input.refund },
          notifyCustomer: input.notifyCustomer,
          staffNote: input.staffNote.slice(0, 255),
        },
        true,
      );

      const payload = data.orderCancel;
      if (payload.orderCancelUserErrors && payload.orderCancelUserErrors.length > 0) {
        const first = payload.orderCancelUserErrors[0]!;
        throw new PortError('shopify', 'shopify.orderCancel', 'rejected', first.message, {
          code: first.code ?? 'INVALID',
        });
      }

      const jobId = payload.jobResult?.id ?? payload.job?.id;
      if (!jobId) {
        throw new PortError(
          'shopify',
          'shopify.orderCancel',
          'unknown_effect',
          'Shopify orderCancel returned neither a jobResult nor userErrors',
        );
      }

      return { jobId };
    },

    async getCancelJob(jobId: string) {
      const data = await executeGraphQL<{
        node: {
          id?: string;
          done?: boolean;
          status?: ShopifyCancelJobStatus;
          errors?: WireOrderCancelUserError[];
        } | null;
      }>('shopify.getCancelJob', 'GetCancelJob', { id: jobId }, false);

      if (!data.node || data.node.status === undefined || data.node.done === undefined) {
        throw new PortError('shopify', 'shopify.getCancelJob', 'not_found', `Cancel job ${jobId} not found`, {
          code: 'NOT_FOUND',
        });
      }

      return {
        done: data.node.done,
        status: data.node.status,
        errors: (data.node.errors ?? []).map((e) => ({
          code: e.code ?? 'INTERNAL_ERROR',
          message: e.message,
        })),
      };
    },

    async createRefund(input): Promise<ShopifyRefundView> {
      const gid = normalizeOrderGid(input.orderId);
      const paymentContext = paymentContextByOrder.get(gid);
      const transaction: {
        orderId: string;
        kind: ShopifyTransactionKind;
        amount: string;
        gateway: string;
        parentId?: string;
      } = {
        orderId: gid,
        kind: 'REFUND',
        amount: input.amount.amount,
        gateway: paymentContext?.gateway ?? 'shopify_payments',
      };
      if (paymentContext?.parentId) {
        transaction.parentId = paymentContext.parentId;
      }

      const data = await executeGraphQL<{
        refundCreate: {
          refund: WireRefund | null;
          userErrors: WireUserError[];
        };
      }>(
        'shopify.refundCreate',
        'RefundCreate',
        {
          idempotencyKey: input.idempotencyKey,
          input: {
            orderId: gid,
            currency: input.amount.currency,
            note: input.note,
            notify: input.notify,
            transactions: [transaction],
          },
        },
        true,
      );

      const payload = data.refundCreate;
      if (payload.userErrors && payload.userErrors.length > 0) {
        const first = payload.userErrors[0]!;
        throw new PortError('shopify', 'shopify.refundCreate', 'rejected', first.message, {
          code: 'USER_ERROR',
        });
      }

      if (!payload.refund) {
        throw new PortError(
          'shopify',
          'shopify.refundCreate',
          'unknown_effect',
          'Shopify refundCreate returned neither a refund nor userErrors',
        );
      }

      return mapRefund(payload.refund);
    },
  };
}
