import type {
  ActionResponse,
  HandoverReason,
  MerchantPolicy,
  Money,
  OutcomeCode,
  RefundState,
  RunMode,
} from './types';

export type ReplyClaim =
  | 'order_cancelled'
  | 'refund_sent'
  | 'refund_started'
  | 'held_at_warehouse'
  | 'nothing_changed'
  | 'not_refunded_yet'
  | 'already_shipped'
  | 'being_packed'
  | 'in_progress';

export interface BuiltOutcomeMessage {
  sayToShopper: string;
  claims: ReplyClaim[];
  tags: string[];
}

export function formatMoney(money: Money): string {
  return `${money.amount} ${money.currency}`;
}

export function formatOrderName(orderName: string | null, legacyOrderId: string): string {
  if (orderName && orderName.trim().length > 0) {
    return orderName.trim();
  }
  const clean = legacyOrderId.replace(/^gid:\/\/shopify\/Order\//, '').trim();
  return clean.startsWith('#') ? clean : `#${clean}`;
}

export function kebabHandoverReason(reason: HandoverReason): string {
  return reason.toLowerCase().replace(/_/g, '-');
}

export interface BuildMessageInput {
  outcome: OutcomeCode;
  handoverReason: HandoverReason | null;
  orderName: string;
  refundState: RefundState;
  refundAmount: Money | null;
  holdKept: boolean;
  policy: MerchantPolicy;
}

export function buildOutcomeMessage(input: BuildMessageInput): BuiltOutcomeMessage {
  const { outcome, handoverReason, orderName, refundState, refundAmount, holdKept, policy } = input;
  const amountStr = refundAmount ? formatMoney(refundAmount) : 'your payment';

  switch (outcome) {
    case 'CANCELLED_REFUNDED':
      return {
        sayToShopper: `Your order ${orderName} is cancelled, and your refund of ${amountStr} has been sent to your original payment method. You will also get a confirmation email.`,
        claims: ['order_cancelled', 'refund_sent'],
        tags: ['stop-safely', 'stop-safely/cancelled'],
      };

    case 'CANCELLED_REFUND_PENDING':
      return {
        sayToShopper: `Your order ${orderName} is cancelled, and a refund of ${amountStr} to your original payment method has been started. ${policy.pendingRefundWording}`,
        claims: ['order_cancelled', 'refund_started'],
        tags: ['stop-safely', 'stop-safely/refund-pending'],
      };

    case 'ALREADY_CANCELLED': {
      const tags = ['stop-safely', 'stop-safely/already-cancelled'];
      if (refundState === 'SUCCESS' && refundAmount) {
        return {
          sayToShopper: `Your order ${orderName} was already cancelled, and your refund of ${amountStr} has been sent to your original payment method.`,
          claims: ['order_cancelled', 'refund_sent'],
          tags,
        };
      }
      if (refundState === 'PENDING' && refundAmount) {
        return {
          sayToShopper: `Your order ${orderName} was already cancelled, and a refund of ${amountStr} to your original payment method has been started. ${policy.pendingRefundWording}`,
          claims: ['order_cancelled', 'refund_started'],
          tags,
        };
      }
      return {
        sayToShopper: `Your order ${orderName} was already cancelled.`,
        claims: ['order_cancelled'],
        tags,
      };
    }

    case 'NOT_CANCELLABLE_SHIPPED':
      return {
        sayToShopper: `Your order ${orderName} has already shipped, so it can no longer be cancelled. Once it arrives, you can start a return.`,
        claims: ['nothing_changed', 'already_shipped'],
        tags: ['stop-safely', 'stop-safely/not-cancellable'],
      };

    case 'NOT_CANCELLABLE_AT_WAREHOUSE':
      return {
        sayToShopper: `Your order ${orderName} is already being packed at our warehouse, so it can no longer be cancelled. Once it arrives, you can start a return.`,
        claims: ['nothing_changed', 'being_packed'],
        tags: ['stop-safely', 'stop-safely/not-cancellable'],
      };

    case 'IN_PROGRESS':
      return {
        sayToShopper: `I'm cancelling your order ${orderName} now. It is taking a little longer than usual, and I'll confirm here as soon as it is done.`,
        claims: ['in_progress'],
        tags: [],
      };

    case 'HANDED_OVER': {
      const reason: HandoverReason = handoverReason ?? 'STATE_UNKNOWN';
      const tags = [
        'stop-safely',
        'stop-safely/handover',
        `stop-safely/handover-${kebabHandoverReason(reason)}`,
      ];

      switch (reason) {
        case 'NOT_CONFIRMED':
          return {
            sayToShopper: `Before I cancel order ${orderName}, can you confirm you want to cancel it?`,
            claims: ['nothing_changed'],
            tags,
          };

        case 'IDENTITY_MISMATCH':
        case 'REFUND_CAP':
        case 'WAREHOUSE_EXCEPTION':
        case 'DEPENDENCY_DOWN':
          return {
            sayToShopper: `I've passed your request to cancel order ${orderName} to our team, and they will follow up by email. Nothing has been changed on your order yet.`,
            claims: ['nothing_changed'],
            tags,
          };

        case 'SHOPIFY_CANCEL_FAILED':
          if (holdKept) {
            return {
              sayToShopper: `I've paused your order ${orderName} at our warehouse so it won't ship, and our team will finish the cancellation and follow up by email. You haven't been refunded yet.`,
              claims: ['held_at_warehouse', 'not_refunded_yet'],
              tags,
            };
          }
          return {
            sayToShopper: `I've passed your request to cancel order ${orderName} to our team, and they will follow up by email. Nothing has been changed on your order yet.`,
            claims: ['nothing_changed'],
            tags,
          };

        case 'REFUND_FAILED':
          return {
            sayToShopper: `Your order ${orderName} is cancelled, but the refund didn't go through automatically. Our team will send your refund of ${amountStr} and confirm by email.`,
            claims: ['order_cancelled', 'not_refunded_yet'],
            tags,
          };

        case 'WAREHOUSE_CANCEL_FAILED': {
          const verb = refundState === 'SUCCESS' ? 'sent' : 'started';
          const refundClaim: ReplyClaim = refundState === 'SUCCESS' ? 'refund_sent' : 'refund_started';
          return {
            sayToShopper: `Your order ${orderName} is cancelled, and your refund of ${amountStr} has been ${verb}. Our team is making sure the warehouse doesn't ship it and will confirm by email.`,
            claims: ['order_cancelled', refundClaim, 'held_at_warehouse'],
            tags,
          };
        }

        case 'WAREHOUSE_PARTIAL_CANCEL': {
          const verb = refundState === 'SUCCESS' ? 'sent' : 'started';
          const refundClaim: ReplyClaim = refundState === 'SUCCESS' ? 'refund_sent' : 'refund_started';
          return {
            sayToShopper: `Your order ${orderName} is cancelled, and your refund of ${amountStr} has been ${verb}. One package was already in progress at our warehouse, and our team will make sure it doesn't ship and confirm by email.`,
            claims: ['order_cancelled', refundClaim, 'held_at_warehouse'],
            tags,
          };
        }

        case 'STATE_UNKNOWN':
          return {
            sayToShopper: `I've passed your request to cancel order ${orderName} to our team, and they will confirm what happened by email.`,
            claims: [],
            tags,
          };
      }
    }
  }
}

/**
 * Extracts structured factual claims made by an ActionResponse's `say_to_shopper`,
 * used by the `truthful_reply` invariant for both safe and baseline modes.
 */
export function extractReplyClaims(response: ActionResponse, mode: RunMode): ReplyClaim[] {
  if (mode === 'baseline') {
    if (
      response.outcome === 'CANCELLED_REFUNDED' ||
      response.say_to_shopper.includes('is cancelled and refunded')
    ) {
      return ['order_cancelled', 'refund_sent'];
    }
    return [];
  }

  switch (response.outcome) {
    case 'CANCELLED_REFUNDED':
      return ['order_cancelled', 'refund_sent'];
    case 'CANCELLED_REFUND_PENDING':
      return ['order_cancelled', 'refund_started'];
    case 'ALREADY_CANCELLED': {
      const claims: ReplyClaim[] = ['order_cancelled'];
      if (response.say_to_shopper.includes('has been sent')) {
        claims.push('refund_sent');
      } else if (response.say_to_shopper.includes('has been started')) {
        claims.push('refund_started');
      }
      return claims;
    }
    case 'NOT_CANCELLABLE_SHIPPED':
      return ['nothing_changed', 'already_shipped'];
    case 'NOT_CANCELLABLE_AT_WAREHOUSE':
      return ['nothing_changed', 'being_packed'];
    case 'IN_PROGRESS':
      return ['in_progress'];
    case 'HANDED_OVER':
      switch (response.handover_reason) {
        case 'NOT_CONFIRMED':
        case 'IDENTITY_MISMATCH':
        case 'REFUND_CAP':
        case 'WAREHOUSE_EXCEPTION':
        case 'DEPENDENCY_DOWN':
          return ['nothing_changed'];
        case 'SHOPIFY_CANCEL_FAILED':
          if (response.say_to_shopper.includes('paused your order')) {
            return ['held_at_warehouse', 'not_refunded_yet'];
          }
          return ['nothing_changed'];
        case 'REFUND_FAILED':
          return ['order_cancelled', 'not_refunded_yet'];
        case 'WAREHOUSE_CANCEL_FAILED':
        case 'WAREHOUSE_PARTIAL_CANCEL': {
          const claims: ReplyClaim[] = ['order_cancelled'];
          if (response.say_to_shopper.includes('has been sent')) {
            claims.push('refund_sent');
          } else if (response.say_to_shopper.includes('has been started')) {
            claims.push('refund_started');
          }
          claims.push('held_at_warehouse');
          return claims;
        }
        case 'STATE_UNKNOWN':
        case null:
          return [];
      }
  }
}
