import { AsyncLocalStorage } from 'node:async_hooks';
import type { IndeterminateGuard, ResourceDeleteResult } from '../types/resource.js';
import { deleteIndeterminateGuards } from './delete-outcome.js';

export interface ReportedDeleteGuard extends IndeterminateGuard {
  readonly physicalId: string;
  readonly resourceType: string;
  readonly provisionedBy?: 'sdk' | 'cc-api' | undefined;
}

const storage = new AsyncLocalStorage<ReportedDeleteGuard[]>();

/** A sink, not a return value: callers must read the guards even when `fn` throws. */
export function collectDeleteGuards<T>(
  sink: ReportedDeleteGuard[],
  fn: () => Promise<T>
): Promise<T> {
  return storage.run(sink, fn);
}

/** Call right after `provider.delete` resolves and before any 'skipped' check that throws. */
export function reportDeleteGuards(
  result: void | ResourceDeleteResult,
  target: Omit<ReportedDeleteGuard, keyof IndeterminateGuard>
): void {
  const sink = storage.getStore();
  if (!sink) return;
  for (const guard of deleteIndeterminateGuards(result)) {
    sink.push({
      guard: guard.guard,
      reason: guard.reason,
      physicalId: target.physicalId,
      resourceType: target.resourceType,
      ...(target.provisionedBy && { provisionedBy: target.provisionedBy }),
    });
  }
}
