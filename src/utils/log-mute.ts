import { AsyncLocalStorage } from 'node:async_hooks';

const mutedStore = new AsyncLocalStorage<true>();

export function withLogMuted<T>(fn: () => T): T {
  return mutedStore.run(true, fn);
}

export function isLogMuted(): boolean {
  return mutedStore.getStore() === true;
}
