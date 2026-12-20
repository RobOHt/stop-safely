import { useMemo, useState } from 'react';
import type { CallRecord, SimResult, TraceEvent } from '../../../src/core/types';
import { formatElapsed, formatFaultLabel, safeJsonStringify } from '../format';

interface TimelinePanelProps {
  result: SimResult;
  playbackMode: 'instant' | 'play';
  visibleEventCount: number;
  isPlaying: boolean;
  onPlay: () => void;
  onPause: () => void;
  onStep: () => void;
  onReset: () => void;
  compact?: boolean;
}

function stepResultTone(kind: string): 'pass' | 'warn' | 'fail' | 'neutral' {
  switch (kind) {
    case 'ok':
      return 'pass';
    case 'compensated':
    case 'skipped':
    case 'stopped':
      return 'warn';
    case 'failed':
    case 'unknown':
      return 'fail';
    default:
      return 'neutral';
  }
}

function CallInspectorRow({
  call,
  startedAt,
  expanded,
  onToggle,
}: {
  call: CallRecord;
  startedAt: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const durationMs = Math.max(0, call.endedAt - call.startedAt);
  const statusTone =
    call.status === null || call.status >= 400
      ? 'fail'
      : call.fault === 'throttled' ||
          call.fault === 'rejected' ||
          call.fault === 'partial' ||
          call.fault === 'refund_failed' ||
          call.fault === 'job_failed'
        ? 'warn'
        : 'pass';

  return (
    <div className={`call-card${call.fault ? ' has-fault' : ''}`}>
      <button
        type="button"
        className="call-summary-btn"
        onClick={onToggle}
        aria-expanded={expanded}
        data-testid={`call-row-${call.id}`}
      >
        <span className="call-summary-left">
          <span className="timeline-time">{formatElapsed(call.startedAt - startedAt)}</span>
          <span className="badge badge-neutral mono">{call.method}</span>
          <span className="call-target">{call.target}</span>
          {call.operationName && <span className="call-op">{call.operationName}</span>}
          {call.fault && (
            <span className="badge badge-fail" title={formatFaultLabel(call.fault)}>
              {call.fault}
            </span>
          )}
        </span>
        <span className="call-summary-right">
          <span className={`badge badge-${statusTone} mono`}>
            {call.status !== null ? `HTTP ${call.status}` : 'Timeout'}
          </span>
          <span className="card-subtitle mono">{durationMs}ms</span>
          <span className="card-subtitle">{expanded ? 'Hide' : 'Wire'}</span>
        </span>
      </button>

      {expanded && (
        <div className="call-inspector" data-testid={`call-inspector-${call.id}`}>
          <div className="inspector-meta">
            <div className="inspector-kv">
              <span className="inspector-k">Endpoint</span>
              <span className="inspector-v">
                {call.method} {call.url}
              </span>
            </div>
            {call.operationName && (
              <div className="inspector-kv">
                <span className="inspector-k">GraphQL Operation</span>
                <span className="inspector-v">{call.operationName}</span>
              </div>
            )}
            <div className="inspector-kv">
              <span className="inspector-k">HTTP Status</span>
              <span className="inspector-v">
                {call.status !== null ? String(call.status) : 'No response (transport error)'}
              </span>
            </div>
            <div className="inspector-kv">
              <span className="inspector-k">Effect Applied</span>
              <span className="inspector-v">
                {call.effectApplied === null
                  ? 'Unknown'
                  : call.effectApplied
                    ? 'Yes'
                    : 'No'}
              </span>
            </div>
            {call.fault && (
              <div className="inspector-kv">
                <span className="inspector-k">Injected Fault</span>
                <span className="inspector-v">
                  {call.fault} ({formatFaultLabel(call.fault)})
                </span>
              </div>
            )}
          </div>

          <div className="json-grid">
            <div className="json-box">
              <div className="json-box-title">Request body (redacted)</div>
              <pre className="json-pre">{safeJsonStringify(call.requestBody)}</pre>
            </div>
            <div className="json-box">
              <div className="json-box-title">Response body</div>
              <pre className="json-pre">{safeJsonStringify(call.responseBody)}</pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function TimelinePanel({
  result,
  playbackMode,
  visibleEventCount,
  isPlaying,
  onPlay,
  onPause,
  onStep,
  onReset,
  compact = false,
}: TimelinePanelProps) {
  const [expandedCalls, setExpandedCalls] = useState<Record<number, boolean>>({});
  const { trace } = result;

  const callById = useMemo(() => {
    const map = new Map<number, CallRecord>();
    for (const c of trace.calls) {
      map.set(c.id, c);
    }
    return map;
  }, [trace.calls]);

  const eventsToShow: TraceEvent[] =
    playbackMode === 'instant'
      ? trace.events
      : trace.events.slice(0, visibleEventCount);

  const totalDurationMs = Math.max(0, trace.endedAt - trace.startedAt);
  const firstResponse = trace.responses[0];
  const firstResponseMs = firstResponse
    ? Math.max(0, firstResponse.at - trace.startedAt)
    : totalDurationMs;

  const toggleCall = (id: number) => {
    setExpandedCalls((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <section className="card" aria-label="Step and call timeline">
      <div className="card-header">
        <div>
          <h2 className="card-title">Step and call timeline</h2>
          <div className="card-subtitle mono">
            {trace.calls.length} HTTP calls | First answer {(firstResponseMs / 1000).toFixed(2)}s |
            Settled {(totalDurationMs / 1000).toFixed(2)}s
          </div>
        </div>

        {playbackMode === 'play' && !compact && (
          <div className="playback-bar">
            <span className="card-subtitle mono">
              {eventsToShow.length}/{trace.events.length}
            </span>
            {isPlaying ? (
              <button type="button" className="btn btn-sm" onClick={onPause}>
                Pause
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={onPlay}
                disabled={eventsToShow.length >= trace.events.length}
              >
                Play
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={onStep}
              disabled={eventsToShow.length >= trace.events.length}
            >
              Step
            </button>
            <button type="button" className="btn btn-sm" onClick={onReset}>
              Reset
            </button>
          </div>
        )}
      </div>

      <div className="card-body">
        {eventsToShow.length === 0 ? (
          <div className="card-subtitle">
            Press Play or Step to watch each step and wire call run in order.
          </div>
        ) : (
          <div className="timeline-list">
            {eventsToShow.map((ev, index) => {
              const relTime = formatElapsed(ev.at - trace.startedAt);

              if (ev.type === 'step_start') {
                return (
                  <div key={`ev-${index}`} className="timeline-event step-start">
                    <span>
                      <span className="timeline-time" style={{ marginRight: 8 }}>
                        {relTime}
                      </span>
                      {ev.title}
                    </span>
                    <span className="card-subtitle mono">{ev.step}</span>
                  </div>
                );
              }

              if (ev.type === 'call') {
                const call = callById.get(ev.callId);
                if (!call) return null;
                return (
                  <CallInspectorRow
                    key={`ev-${index}-call-${call.id}`}
                    call={call}
                    startedAt={trace.startedAt}
                    expanded={Boolean(expandedCalls[call.id])}
                    onToggle={() => toggleCall(call.id)}
                  />
                );
              }

              if (ev.type === 'step_end') {
                return (
                  <div key={`ev-${index}`} className="timeline-event step-end">
                    <span className="timeline-time">{relTime}</span>
                    <span className={`badge badge-${stepResultTone(ev.result)}`}>
                      {ev.result}
                    </span>
                    <span>{ev.detail}</span>
                  </div>
                );
              }

              if (ev.type === 'decision') {
                return (
                  <div key={`ev-${index}`} className="timeline-event decision">
                    <span className="timeline-time">{relTime}</span>
                    <span className="badge badge-neutral">Decision</span>
                    <span>{ev.detail}</span>
                  </div>
                );
              }

              if (ev.type === 'compensation') {
                return (
                  <div key={`ev-${index}`} className="timeline-event compensation">
                    <span className="timeline-time">{relTime}</span>
                    <span className="badge badge-warn">Compensation</span>
                    <span>{ev.detail}</span>
                  </div>
                );
              }

              if (ev.type === 'background') {
                return (
                  <div key={`ev-${index}`} className="timeline-event background-ev">
                    <span className="timeline-time">{relTime}</span>
                    <span className="badge badge-neutral">Background</span>
                    <span>{ev.detail}</span>
                  </div>
                );
              }

              return (
                <div key={`ev-${index}`} className="timeline-event respond-ev">
                  <span>
                    <span className="timeline-time" style={{ marginRight: 8 }}>
                      {relTime}
                    </span>
                    Action answered <strong className="mono">{ev.outcome}</strong> ({ev.via})
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
