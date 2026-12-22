/**
 * A Cloud Control revert must re-send removed properties: a late-applied removal can otherwise
 * land after the rollback.
 */
import type { ResourceState } from '../../types/state.js';
import { MERGE_SEMANTICS_KEYS } from '../unsettled-convergence.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { ccUnsentRemovalReaddKeys } from '../../provisioning/cc-kept-removal-revert.js';
import { holdsOnlyReadOnlyMembers } from '../../provisioning/cc-read-only-removal-proof.js';

interface UnsettledContext {
  unsettledProperties?: ReadonlySet<string>;
  unsettledItems?: ReadonlyMap<string, ReadonlySet<string>>;
}

function holdsSomething(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

export function snapshotReadModelKeys(record: ResourceState): Set<string> {
  const observed = record.provisionedBy === 'cc-api' ? record.observedProperties : undefined;
  const omitted = new Set([
    ...(record.ccReadModelOmittedKeys ?? []),
    ...unsettledPropertiesOf(record),
  ]);
  return new Set(
    Object.entries(observed ?? {})
      .filter(([name, value]) => !omitted.has(name) && holdsSomething(value))
      .map(([name]) => name)
  );
}

export function withForwardRemovals<C extends UnsettledContext>(
  context: C,
  restored: ResourceState,
  forward: ResourceState['properties'] | undefined,
  revertVia: string | undefined
): C & { unsettledProperties?: ReadonlySet<string>; restoredReadModelKeys?: ReadonlySet<string> } {
  const declared = restored.properties;
  if (revertVia !== 'cc-api' || declared == null || forward == null) return context;
  const type = restored.resourceType;
  const unsent = ccUnsentRemovalReaddKeys(type, declared, forward, { replayingState: true });
  const removed = Object.keys(declared).filter(
    (name) =>
      !MERGE_SEMANTICS_KEYS.has(name) &&
      !unsent.has(name) &&
      !holdsOnlyReadOnlyMembers(type, name, declared[name]) &&
      declared[name] != null &&
      forward[name] == null
  );
  if (removed.length === 0) return context;
  const readKeys = snapshotReadModelKeys(restored);
  return {
    ...context,
    unsettledProperties: new Set([...(context.unsettledProperties ?? []), ...removed]),
    ...(readKeys.size > 0 && { restoredReadModelKeys: readKeys }),
  };
}
