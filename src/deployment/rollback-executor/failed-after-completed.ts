import type { ResourceState } from '../../types/state.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { seedsDeleteFirstGuard } from './plan/delete-first.js';
import { rolePoliciesBehind } from './plan/role-policy-order.js';
import { isReplacementOp } from './plan/classify.js';
import { attemptReader, stringLeaves } from './moved-id-readers.js';
import { isReadList } from './attempt-reads.js';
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
 * Whether the attempt may use the new copy of a replacement, or a created resource that does: the
 * replacement's reversal deletes both, possibly ahead of the policies, while the attempt uses them.
 */
function mayReadReplaced(
  op: FailedOperation,
  stateResources: Records,
  completedOps: readonly CompletedOperation[]
): boolean {
  const replaced = new Set(completedOps.filter(isReplacementOp).map((c) => c.logicalId));
  if (replaced.size === 0) return false;
  if (!isReadList(op.reads)) return true;
  // Only what it changed: a value its old record already held reads nothing new.
  const sent = stringLeaves(attemptReader(op, true)?.record.properties ?? {});
  const spelled = completedOps.filter(
    ({ physicalId }) =>
      typeof physicalId === 'string' &&
      physicalId.trim() !== '' &&
      sent.some((leaf) => leaf.includes(physicalId))
  );
  const reached = new Set([...op.reads, ...spelled.map((c) => c.logicalId)]);
  // An in-place revert deletes nothing, so the walk stops there; a custom resource's may.
  const stops = new Set(
    completedOps
      .filter((c) => c.changeType !== 'CREATE' && !isCustomResourceType(c.resourceType))
      .map((c) => c.logicalId)
  );
  for (const id of reached) {
    if (replaced.has(id)) return true;
    if (stops.has(id)) continue;
    for (const dependency of recordOf(stateResources, id)?.dependencies ?? []) {
      reached.add(dependency);
    }
  }
  return false;
}

/**
 * For each failed Update, the completed operations whose reversal its revert needs: those that
 * changed a custom resource's handler, and the policies of a role its old configuration reaches.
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
  const updates = failedOps.filter(
    (op) => op.changeType === 'UPDATE' && !seedsDeleteFirstGuard(op)
  );
  const policies = rolePoliciesBehind(
    updates.map((op) => op.logicalId),
    changed,
    [...Object.keys(stateResources), ...changed],
    (id) =>
      completedOps.find((op) => op.logicalId === id)?.previousState ?? recordOf(stateResources, id)
  );
  const wait = (op: FailedOperation, ids: Iterable<string>): void => {
    const own = new Set([...(out.get(op) ?? []), ...ids]);
    own.delete(op.logicalId);
    if (own.size > 0) out.set(op, own);
  };
  for (const op of updates) {
    const grants = policies.get(op.logicalId);
    if (grants !== undefined && !mayReadReplaced(op, stateResources, completedOps)) {
      wait(op, grants);
    }
    if (!isCustomResourceType(op.resourceType)) continue;
    const token = recordOf(stateResources, op.logicalId)?.properties?.['ServiceToken'];
    if (typeof token !== 'string') continue;
    const handlers = [...withDependencies(recordsOf, [op.logicalId])].filter((id) =>
      recordsOf(id).some((record) => isTarget(record, token))
    );
    const upstream = withDependencies(recordsOf, handlers);
    wait(
      op,
      changed.filter((id) => upstream.has(id))
    );
  }
  return out;
}
