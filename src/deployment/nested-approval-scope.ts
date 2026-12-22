import { AsyncLocalStorage } from 'node:async_hooks';

const releaseStore = new AsyncLocalStorage<() => void>();

export function withNestedApprovalRelease<T>(release: () => void, fn: () => T): T {
  return releaseStore.run(release, fn);
}

export function withoutNestedApprovalRelease<T>(fn: () => T): T {
  return releaseStore.exit(fn);
}

export function getNestedApprovalRelease(): (() => void) | undefined {
  return releaseStore.getStore();
}
