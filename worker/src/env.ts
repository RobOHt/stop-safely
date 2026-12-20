import { DEFAULT_POLICY, type MerchantPolicy, type Money } from '../../src/core/types';

export interface Env {
  ORDER_RUNS: DurableObjectNamespace;
  SHOPIFY_SHOP?: string;
  SHOPIFY_TOKEN?: string;
  SHIPBOB_TOKEN?: string;
  SHIPBOB_CHANNEL_ID?: string;
  GORGIAS_DOMAIN?: string;
  GORGIAS_EMAIL?: string;
  GORGIAS_API_KEY?: string;
  GORGIAS_BOT_USER_ID?: string;
  MERCHANT_SECRET?: string;
  DEMO_MODE?: string;
  // Optional merchant policy overrides
  STORE_NAME?: string;
  REFUND_CAP_AMOUNT?: string;
  REFUND_CAP_CURRENCY?: string;
  RESPONSE_BUDGET_MS?: string;
  RESTOCK?: string;
  NOTIFY_CUSTOMER?: string;
  KEEP_HOLD_WHEN_SHOPIFY_REFUSES?: string;
  PENDING_REFUND_WORDING?: string;
}

export function isDemoMode(env: Env): boolean {
  return env.DEMO_MODE?.trim().toLowerCase() === 'true';
}

function parseOptionalBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  return undefined;
}

function parseOptionalRefundCap(env: Env): Money | null | undefined {
  if (env.REFUND_CAP_AMOUNT === undefined) return undefined;
  const raw = env.REFUND_CAP_AMOUNT.trim();
  if (raw === '' || raw.toLowerCase() === 'none' || raw.toLowerCase() === 'null') {
    return null;
  }
  if (/^\d+(?:\.\d{1,2})?$/.test(raw)) {
    const currency = env.REFUND_CAP_CURRENCY?.trim() || DEFAULT_POLICY.refundCap?.currency || 'USD';
    return { amount: raw, currency };
  }
  return undefined;
}

export function buildMerchantPolicy(
  env: Env,
  scenarioPolicy?: Partial<MerchantPolicy>,
): MerchantPolicy {
  const envOverrides: Partial<MerchantPolicy> = {};

  if (env.STORE_NAME && env.STORE_NAME.trim().length > 0) {
    envOverrides.storeName = env.STORE_NAME.trim();
  }

  const refundCap = parseOptionalRefundCap(env);
  if (refundCap !== undefined) {
    envOverrides.refundCap = refundCap;
  }

  if (env.RESPONSE_BUDGET_MS !== undefined) {
    const parsedBudget = Number(env.RESPONSE_BUDGET_MS.trim());
    if (Number.isFinite(parsedBudget) && parsedBudget > 0) {
      envOverrides.responseBudgetMs = Math.trunc(parsedBudget);
    }
  }

  const restock = parseOptionalBool(env.RESTOCK);
  if (restock !== undefined) {
    envOverrides.restock = restock;
  }

  const notifyCustomer = parseOptionalBool(env.NOTIFY_CUSTOMER);
  if (notifyCustomer !== undefined) {
    envOverrides.notifyCustomer = notifyCustomer;
  }

  const keepHold = parseOptionalBool(env.KEEP_HOLD_WHEN_SHOPIFY_REFUSES);
  if (keepHold !== undefined) {
    envOverrides.keepHoldWhenShopifyRefuses = keepHold;
  }

  if (env.PENDING_REFUND_WORDING && env.PENDING_REFUND_WORDING.trim().length > 0) {
    envOverrides.pendingRefundWording = env.PENDING_REFUND_WORDING.trim();
  }

  return {
    ...DEFAULT_POLICY,
    ...envOverrides,
    ...(scenarioPolicy ?? {}),
  };
}
