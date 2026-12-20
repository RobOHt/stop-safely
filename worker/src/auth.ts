import type { CancelRequest, ShopifyCancelReason } from '../../src/core/types';

export const VALID_CANCEL_REASONS: readonly ShopifyCancelReason[] = [
  'CUSTOMER',
  'DECLINED',
  'FRAUD',
  'INVENTORY',
  'STAFF',
  'OTHER',
];

const VALID_REASON_SET = new Set<string>(VALID_CANCEL_REASONS);

/**
 * Constant-time string comparison over UTF-8 bytes without Node crypto.
 * Always iterates over the longer byte sequence and mixes length difference
 * into the accumulator to avoid early-exit timing leaks.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i++) {
    const byteA = i < bytesA.length ? bytesA[i]! : 0;
    const byteB = i < bytesB.length ? bytesB[i]! : 0;
    diff |= byteA ^ byteB;
  }
  return diff === 0;
}

/**
 * Validates `Authorization: Bearer <secret>` in constant time.
 * Rejects missing or empty secrets without ever echoing secret material.
 */
export function verifyBearerAuth(
  authorizationHeader: string | null,
  expectedSecret: string | undefined,
): boolean {
  if (!expectedSecret || expectedSecret.length === 0) {
    return false;
  }
  if (!authorizationHeader) {
    return false;
  }

  const spaceIdx = authorizationHeader.indexOf(' ');
  if (spaceIdx <= 0) {
    return false;
  }

  const scheme = authorizationHeader.slice(0, spaceIdx);
  const token = authorizationHeader.slice(spaceIdx + 1).trim();
  if (scheme.toLowerCase() !== 'bearer' || token.length === 0) {
    return false;
  }

  return constantTimeEqual(token, expectedSecret);
}

export type CancelRequestValidationResult =
  | { ok: true; value: CancelRequest }
  | { ok: false; details: string[] };

/**
 * Strict validation for incoming CancelRequest JSON bodies.
 * Never echoes raw secrets, headers, or sensitive values in error details.
 */
export function validateCancelRequest(raw: unknown): CancelRequestValidationResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, details: ['Request body must be a JSON object.'] };
  }

  const obj = raw as Record<string, unknown>;
  const details: string[] = [];

  const ticketId = obj.ticket_id;
  if (
    typeof ticketId !== 'number' ||
    !Number.isFinite(ticketId) ||
    !Number.isInteger(ticketId) ||
    ticketId <= 0
  ) {
    details.push('ticket_id must be a positive integer.');
  }

  const orderIdRaw = obj.order_id;
  let orderId = '';
  if (typeof orderIdRaw !== 'string' || orderIdRaw.trim().length === 0) {
    details.push('order_id must be a non-empty string.');
  } else {
    orderId = orderIdRaw.trim();
    const gidPrefix = 'gid://shopify/Order/';
    if (orderId.startsWith(gidPrefix) && orderId.slice(gidPrefix.length).trim().length === 0) {
      details.push('order_id must contain an order identifier.');
    }
  }

  const emailRaw = obj.customer_email;
  let customerEmail = '';
  if (typeof emailRaw !== 'string' || emailRaw.trim().length === 0) {
    details.push('customer_email must be a non-empty email string.');
  } else {
    customerEmail = emailRaw.trim();
    const atIdx = customerEmail.indexOf('@');
    if (atIdx <= 0 || atIdx >= customerEmail.length - 1 || /\s/.test(customerEmail)) {
      details.push('customer_email must be a valid email address containing @.');
    }
  }

  const reasonRaw = obj.reason;
  if (typeof reasonRaw !== 'string' || !VALID_REASON_SET.has(reasonRaw)) {
    details.push(`reason must be one of: ${VALID_CANCEL_REASONS.join(', ')}.`);
  }

  const confirmedRaw = obj.shopper_confirmed;
  if (typeof confirmedRaw !== 'boolean') {
    details.push('shopper_confirmed must be a boolean.');
  }

  if (details.length > 0) {
    return { ok: false, details };
  }

  return {
    ok: true,
    value: {
      ticket_id: ticketId as number,
      order_id: orderId,
      customer_email: customerEmail,
      reason: reasonRaw as ShopifyCancelReason,
      shopper_confirmed: confirmedRaw as boolean,
    },
  };
}
