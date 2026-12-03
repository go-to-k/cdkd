import { AsyncLocalStorage } from 'node:async_hooks';

const mutedStore = new AsyncLocalStorage<true>();

/**
 * Run `fn` with the logger's debug, info and warn lines dropped; errors still
 * print. For a call that repeats work whose lines the next call prints anyway:
 * a destroy-then-create replacement runs `create()`'s pre-flight once more
 * through `refuseCreate` before the delete, and `create()` then warns as
 * before (go-to-k/cdkd#7627). Its own module, so a test mocking `logger.js`
 * keeps it.
 */
export function withLogMuted<T>(fn: () => T): T {
  return mutedStore.run(true, fn);
}

/** Whether the caller runs inside {@link withLogMuted}. */
export function isLogMuted(): boolean {
  return mutedStore.getStore() === true;
}
