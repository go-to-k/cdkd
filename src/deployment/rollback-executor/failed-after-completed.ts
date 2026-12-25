import type { ResourceState } from '../../types/state.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { seedsDeleteFirstGuard } from './plan/delete-first.js';
import type { CompletedOperation, FailedOperation } from './types.js';

type Records = Record<string, ResourceState>;

const recordOf = (records: Records, id: string): ResourceState | undefined =>
  Object.hasOwn(records, id) ? records[id] : undefined;

type RecordsOf = (id: string) => readonly ResourceState[];

/** `ids` and everything their records depend on, at any distance. */
function withDependencies(recordsOf: RecordsOf, ids: readonly string[]): Set<string> {
  const seen = new Set(ids);
  for (const id of seen) {
    for (const record of recordsOf(id)) {
      for (const dependency of record.dependencies ?? []) seen.add(dependency);
    }
  }
  return seen;
}

/** Any attribute: a nested stack holds its handler's ARN as an output. */
function isTarget({ physicalId, attributes }: ResourceState, serviceToken: string): boolean {
  if (physicalId === serviceToken) return true;
  if (Object.values(attributes ?? {}).includes(serviceToken)) return true;
  const name = /(?:^|:)function:([^:]+)/.exec(serviceToken)?.[1];
  return name !== undefined && physicalId === name;
}

/**
 * For each failed custom resource Update, the completed operations that changed its handler. The
 * revert calls the handler, so it waits for theirs.
 */
export function handlerChanges(
  failedOps: readonly FailedOperation[],
  stateResources: Records,
  completedOps: readonly CompletedOperation[]
): Map<FailedOperation, ReadonlySet<string>> {
  const out = new Map<FailedOperation, ReadonlySet<string>>();
  const changed = completedOps.filter((op) => op.changeType !== 'CREATE').map((op) => op.logicalId);
  if (changed.length === 0) return out;
  // Both records of a changed resource: the token names the one before the deploy.
  const recordsOf: RecordsOf = (id) =>
    [
      recordOf(stateResources, id),
      ...completedOps.filter((op) => op.logicalId === id).map((op) => op.previousState),
    ].filter((record) => record !== undefined);
  for (const op of failedOps) {
    if (op.changeType !== 'UPDATE' || !isCustomResourceType(op.resourceType)) continue;
    const token = recordOf(stateResources, op.logicalId)?.properties?.['ServiceToken'];
    if (typeof token !== 'string' || seedsDeleteFirstGuard(op)) continue;
    const handlers = [...withDependencies(recordsOf, [op.logicalId])].filter((id) =>
      recordsOf(id).some((record) => isTarget(record, token))
    );
    const upstream = withDependencies(recordsOf, handlers);
    const own = new Set(changed.filter((id) => id !== op.logicalId && upstream.has(id)));
    if (own.size > 0) out.set(op, own);
  }
  return out;
}
