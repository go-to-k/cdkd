import { AsyncLocalStorage } from 'node:async_hooks';

const scope = new AsyncLocalStorage<true>();

export function withoutDriftLookups<T>(fn: () => Promise<T>): Promise<T> {
  return scope.run(true, fn);
}

export function driftLookupsBarred(): boolean {
  return scope.getStore() === true;
}
