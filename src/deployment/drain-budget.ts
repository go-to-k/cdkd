import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Not keyed by resolver context: concurrent resolves can share one context and would spend each
 * other's budget.
 */
export interface DrainBudget {
  remaining: number | undefined;
  waiting: number;
  since: number | undefined;
}

export const drainDeadlines = new AsyncLocalStorage<DrainBudget>();

export async function withSharedDrainBudget<T>(fn: () => Promise<T>): Promise<T> {
  const open = drainDeadlines.getStore();
  if (open !== undefined) return await fn();
  return await drainDeadlines.run({ remaining: undefined, waiting: 0, since: undefined }, fn);
}
