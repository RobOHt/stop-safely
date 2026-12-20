import type { SimResult } from '../../../src/core/types';
import {
  formatElapsed,
  formatHandoverReason,
  formatOutcome,
  outcomeTone,
} from '../format';

interface ConversationCardProps {
  result: SimResult;
  compact?: boolean;
  /** Optional playback cutoff: hides final reply until playback reaches the respond event. */
  visibleResponseCount?: number;
}

export function ConversationCard({
  result,
  compact = false,
  visibleResponseCount,
}: ConversationCardProps) {
  const { scenario, trace } = result;
  const responses = trace.responses;
  const shownCount =
    visibleResponseCount === undefined
      ? responses.length
      : Math.min(responses.length, visibleResponseCount);
  const shownResponses = responses.slice(0, shownCount);
  const finalResp =
    shownResponses.length > 0 ? shownResponses[shownResponses.length - 1]!.response : null;

  const modeLabel = result.mode === 'safe' ? 'Stop Safely' : 'Plain two step action';
  const orderName = scenario.order.name;
  const totalText = `${scenario.order.total.amount} ${scenario.order.total.currency}`;

  return (
    <section className="card" aria-label={`Conversation (${modeLabel})`}>
      <div className="card-header">
        <h2 className="card-title">Conversation</h2>
        <span className="card-subtitle mono">
          Ticket #{scenario.ticket.ticketId} | Order {orderName} ({totalText})
        </span>
      </div>
      <div className="card-body">
        <div className="chat-transcript">
          {!compact && (
            <>
              <div className="chat-msg shopper">
                <div className="chat-meta">
                  <span className="chat-sender">
                    Shopper ({scenario.ticket.customerEmail})
                  </span>
                </div>
                <p className="chat-text">
                  Hi, I placed order {orderName} a little while ago. Could you cancel it and refund
                  my payment?
                </p>
              </div>

              <div className="chat-msg">
                <div className="chat-meta">
                  <span className="chat-sender">AI Agent</span>
                </div>
                <p className="chat-text">
                  I can cancel order {orderName} ({totalText}) for you. Please confirm that you
                  want to cancel this order.
                </p>
              </div>

              <div className="chat-msg shopper">
                <div className="chat-meta">
                  <span className="chat-sender">Shopper</span>
                </div>
                <p className="chat-text">
                  {scenario.request.shopper_confirmed
                    ? 'Yes, please cancel the order.'
                    : 'Actually, let me check first.'}
                </p>
              </div>
            </>
          )}

          {shownResponses.length === 0 ? (
            <div className="chat-msg action-event">
              <span>Running {modeLabel} for order {orderName}...</span>
              <span className="badge badge-neutral">In flight</span>
            </div>
          ) : (
            shownResponses.map((entry, idx) => {
              const isFinal = idx === shownResponses.length - 1;
              const resp = entry.response;
              const elapsed = formatElapsed(entry.at - trace.startedAt);
              const viaLabel =
                entry.via === 'initial'
                  ? 'Initial call'
                  : entry.via === 'duplicate'
                    ? 'Duplicate call'
                    : 'Follow up call';

              if (!isFinal) {
                return (
                  <div key={`${entry.via}-${entry.at}-${idx}`} className="chat-msg action-event">
                    <span>
                      <strong>{viaLabel}</strong> answered{' '}
                      <span className="mono">{resp.outcome}</span>
                      {resp.check_again_after_seconds !== null
                        ? ` (follow up in ${resp.check_again_after_seconds}s)`
                        : ''}
                    </span>
                    <span className="mono">{elapsed}</span>
                  </div>
                );
              }

              const reasonText = formatHandoverReason(resp.handover_reason);
              return (
                <div key={`${entry.via}-${entry.at}-${idx}`} className="chat-msg agent-reply">
                  <div className="chat-meta">
                    <span className="chat-sender">AI Agent reply ({viaLabel})</span>
                    <span className="mono card-subtitle">{elapsed}</span>
                  </div>
                  <p className="chat-text" data-testid={`shopper-reply-${result.mode}`}>
                    {resp.say_to_shopper}
                  </p>
                  <div className="chat-badges">
                    <span
                      className={`badge badge-${outcomeTone(resp.outcome)}`}
                      data-testid={`outcome-badge-${result.mode}`}
                    >
                      {formatOutcome(resp.outcome)}
                    </span>
                    {reasonText && (
                      <span className="badge badge-neutral">Reason: {reasonText}</span>
                    )}
                    {resp.safe_to_retry && (
                      <span className="badge badge-accent">Safe to retry</span>
                    )}
                  </div>
                </div>
              );
            })
          )}

          {finalResp && responses.length > 1 && shownCount === responses.length && (
            <div className="card-subtitle">
              Total action responses recorded: {responses.length} ({responses.map((r) => r.via).join(', ')}).
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
