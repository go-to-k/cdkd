import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage<{ holder: string | undefined }>();

/** `undefined` shadows an outer scope, so a nested child's create never uses its parent's license. */
export function withLicensedNameHolder<T>(holder: string | undefined, fn: () => T): T {
  return storage.run({ holder }, fn);
}

export function licensedNameHolder(): string | undefined {
  return storage.getStore()?.holder;
}
