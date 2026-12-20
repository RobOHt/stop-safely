import type { JournalStore, RunState } from './types';

function cloneRunState(state: RunState): RunState {
  return JSON.parse(JSON.stringify(state)) as RunState;
}

/**
 * In-memory JournalStore with per-key FIFO async mutex locking.
 * Safe in browsers, Cloudflare Workers, and Node without external dependencies.
 */
export function createMemoryJournal(): JournalStore {
  const store = new Map<string, RunState>();
  const chains = new Map<string, Promise<void>>();

  return {
    async get(key: string): Promise<RunState | null> {
      const existing = store.get(key);
      return existing ? cloneRunState(existing) : null;
    },

    async put(state: RunState): Promise<void> {
      store.set(state.idempotencyKey, cloneRunState(state));
    },

    async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = chains.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = prev.then(() => gate);
      chains.set(key, tail);

      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (chains.get(key) === tail) {
          chains.delete(key);
        }
      }
    },
  };
}
