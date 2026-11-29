import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * go-to-k/cdkd#7312: how a nested child tells its parent's deploy that its
 * `--require-approval` question is behind it.
 *
 * While the parent asks for approval, its nested-stack rows still have to
 * ask their own (a child's plan is known only once its row runs). The parent
 * holds every row that its nested rows do not wait on until each child has
 * asked, so a "no" leaves those rows untouched. The deploy engine binds the
 * release of the row being provisioned around a nested-stack row's provider
 * call; `NestedStackProvider` reads it and hands it to the child engine as
 * `DeployEngineOptions.onApprovalSettled`.
 */
const releaseStore = new AsyncLocalStorage<() => void>();

export function withNestedApprovalRelease<T>(release: () => void, fn: () => T): T {
  return releaseStore.run(release, fn);
}

/** Runs `fn` with no release bound: a row that is not a nested row's write. */
export function withoutNestedApprovalRelease<T>(fn: () => T): T {
  return releaseStore.exit(fn);
}

/** The release bound for the nested row in flight, or `undefined` outside one. */
export function getNestedApprovalRelease(): (() => void) | undefined {
  return releaseStore.getStore();
}
