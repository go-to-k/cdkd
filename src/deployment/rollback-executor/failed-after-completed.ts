import type { ResourceState } from '../../types/state.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { seedsDeleteFirstGuard } from './plan/delete-first.js';
import type { CompletedOperation, FailedOperation } from './types.js';

type Records = Record<string, ResourceState>;

const recordOf = (records: Records, id: string): ResourceState | undefined =>
  Object.hasOwn(records, id) ? records[id] : undefined;

/** `ids` and everything their records depend on, at any distance. */
function withDependencies(records: Records, ids: readonly string[]): Set<string> {
  const seen = new Set(ids);
  for (const id of seen) {
    for (const dependency of recordOf(records, id)?.dependencies ?? []) seen.add(dependency);
  }
  return seen;
}

function isTarget(record: ResourceState | undefined, serviceToken: string): boolean {
  if (record === undefined) return false;
  const { physicalId, attributes } = record;
  if (physicalId === serviceToken || attributes?.['Arn'] === serviceToken) return true;
  const name = /:function:([^:]+)/.exec(serviceToken)?.[1];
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
  for (const op of failedOps) {
    if (op.changeType !== 'UPDATE' || !isCustomResourceType(op.resourceType)) continue;
    const token = recordOf(stateResources, op.logicalId)?.properties?.['ServiceToken'];
    if (typeof token !== 'string' || seedsDeleteFirstGuard(op)) continue;
    const handlers = [...withDependencies(stateResources, [op.logicalId])].filter((id) =>
      isTarget(recordOf(stateResources, id), token)
    );
    const upstream = withDependencies(stateResources, handlers);
    const own = new Set(changed.filter((id) => id !== op.logicalId && upstream.has(id)));
    if (own.size > 0) out.set(op, own);
  }
  return out;
}
