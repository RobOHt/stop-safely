import type { CallRecord, StepId, TraceEvent, TraceRecorder } from './types';

/**
 * Per-invocation trace recorder. Tracks current step and links incoming CallRecords
 * to the active step as 'call' trace events.
 */
export function createTraceRecorder(): TraceRecorder {
  let currentStep: StepId | null = null;
  const recordedEvents: TraceEvent[] = [];
  const recordedCalls: CallRecord[] = [];

  return {
    setStep(step: StepId | null): void {
      currentStep = step;
    },

    event(e: TraceEvent): void {
      recordedEvents.push(e);
    },

    call(c: CallRecord): void {
      recordedCalls.push(c);
      recordedEvents.push({
        type: 'call',
        at: c.startedAt,
        step: currentStep ?? 'external',
        callId: c.id,
      });
    },

    events(): TraceEvent[] {
      return [...recordedEvents];
    },

    calls(): CallRecord[] {
      return [...recordedCalls];
    },
  };
}
