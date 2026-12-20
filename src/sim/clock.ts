import type { Clock } from '../core/types';

interface ScheduledItem {
  at: number;
  seq: number;
  kind: 'callback' | 'sleep';
  cancelled: boolean;
  run: () => void;
}

function scheduleTurn(fn: () => void): void {
  const g = globalThis as {
    setImmediate?: (cb: () => void) => unknown;
    MessageChannel?: typeof MessageChannel;
  };
  if (typeof g.setImmediate === 'function') {
    g.setImmediate(fn);
    return;
  }
  if (typeof g.MessageChannel === 'function') {
    const channel = new g.MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      fn();
    };
    channel.port2.postMessage(null);
    return;
  }
  // Fallback for runtimes without setImmediate or MessageChannel.
  let remaining = 32;
  const step = () => {
    if (--remaining <= 0) {
      fn();
    } else {
      queueMicrotask(step);
    }
  };
  queueMicrotask(step);
}

function compareItems(a: ScheduledItem, b: ScheduledItem): number {
  if (a.at !== b.at) return a.at - b.at;
  if (a.kind !== b.kind) return a.kind === 'callback' ? -1 : 1;
  return a.seq - b.seq;
}

/**
 * Deterministic virtual clock.
 *
 * - Never waits on real wall-clock timers.
 * - While one or more `sleep()` promises are pending, automatically advances virtual time
 *   in exact chronological order after all pending microtasks settle (so concurrent sleepers,
 *   `Promise.race` budget timers, and background scheduled jobs all interleave deterministically).
 * - While no `sleep()` is pending, virtual time stays frozen unless `advanceBy`, `advanceTo`,
 *   or `drain` is called explicitly.
 */
export class VirtualClock implements Clock {
  private currentTime: number;
  private seq = 0;
  private queue: ScheduledItem[] = [];
  private pumpScheduled = false;

  constructor(initialTimeMs = 0) {
    this.currentTime = initialTimeMs;
  }

  now(): number {
    return this.currentTime;
  }

  sleep(ms: number): Promise<void> {
    const delay = Math.max(0, ms);
    return new Promise<void>((resolve) => {
      this.enqueue({
        at: this.currentTime + delay,
        seq: ++this.seq,
        kind: 'sleep',
        cancelled: false,
        run: resolve,
      });
      this.ensurePump();
    });
  }

  /**
   * Schedule a background callback (for example, a Shopify async cancel job completing)
   * at `now() + delayMs`. Returns a cancel function.
   */
  schedule(delayMs: number, fn: () => void): () => void {
    const delay = Math.max(0, delayMs);
    const item: ScheduledItem = {
      at: this.currentTime + delay,
      seq: ++this.seq,
      kind: 'callback',
      cancelled: false,
      run: fn,
    };
    this.enqueue(item);
    return () => {
      item.cancelled = true;
    };
  }

  /** Synchronously advance virtual time by `ms`, firing all due callbacks and resolving due sleepers. */
  advanceBy(ms: number): void {
    const delta = Math.max(0, ms);
    this.advanceTo(this.currentTime + delta);
  }

  /** Synchronously advance virtual time to `targetMs`, firing all items due up to `targetMs`. */
  advanceTo(targetMs: number): void {
    const limit = Math.max(this.currentTime, targetMs);
    while (true) {
      this.compactFront();
      const head = this.queue[0];
      if (!head || head.at > limit) break;
      this.stepToNextTimestamp();
    }
    if (limit > this.currentTime) {
      this.currentTime = limit;
    }
  }

  /**
   * Drain all pending scheduled callbacks and sleepers up to an optional virtual time budget,
   * yielding a turn between timestamps so async continuations can schedule follow-up work.
   */
  async drain(maxMs?: number): Promise<void> {
    const limit = maxMs !== undefined ? this.currentTime + Math.max(0, maxMs) : Number.POSITIVE_INFINITY;
    while (true) {
      this.compactFront();
      const head = this.queue[0];
      if (!head || head.at > limit) break;
      this.stepToNextTimestamp();
      await new Promise<void>((resolve) => scheduleTurn(resolve));
    }
  }

  pendingCount(): number {
    let count = 0;
    for (const item of this.queue) {
      if (!item.cancelled) count++;
    }
    return count;
  }

  private enqueue(item: ScheduledItem): void {
    this.queue.push(item);
    // Keep queue sorted in ascending (at, kind, seq) order.
    let i = this.queue.length - 1;
    while (i > 0) {
      const parent = this.queue[i - 1]!;
      if (compareItems(parent, item) <= 0) break;
      this.queue[i] = parent;
      this.queue[i - 1] = item;
      i--;
    }
  }

  private compactFront(): void {
    while (this.queue.length > 0 && this.queue[0]!.cancelled) {
      this.queue.shift();
    }
  }

  private hasActiveSleep(): boolean {
    for (const item of this.queue) {
      if (!item.cancelled && item.kind === 'sleep') return true;
    }
    return false;
  }

  private ensurePump(): void {
    if (this.pumpScheduled) return;
    if (!this.hasActiveSleep()) return;
    this.pumpScheduled = true;
    scheduleTurn(() => this.pump());
  }

  private pump(): void {
    this.pumpScheduled = false;
    this.compactFront();
    if (!this.hasActiveSleep()) {
      return;
    }
    this.stepToNextTimestamp();
    if (this.hasActiveSleep()) {
      this.ensurePump();
    }
  }

  private stepToNextTimestamp(): void {
    this.compactFront();
    const head = this.queue[0];
    if (!head) return;

    const targetAt = Math.max(this.currentTime, head.at);
    this.currentTime = targetAt;

    // First execute all callbacks due at or before targetAt (callbacks may schedule new items at targetAt).
    while (true) {
      this.compactFront();
      const next = this.queue[0];
      if (!next || next.at > targetAt || next.kind !== 'callback') break;
      this.queue.shift();
      next.run();
    }

    // Then resolve all sleepers due at or before targetAt.
    const dueSleepers: ScheduledItem[] = [];
    while (true) {
      this.compactFront();
      const next = this.queue[0];
      if (!next || next.at > targetAt) break;
      if (next.kind === 'callback') {
        // Any newly scheduled immediate callback runs before waking sleepers.
        this.queue.shift();
        next.run();
        continue;
      }
      this.queue.shift();
      dueSleepers.push(next);
    }

    for (const sleeper of dueSleepers) {
      if (!sleeper.cancelled) {
        sleeper.run();
      }
    }
  }
}
