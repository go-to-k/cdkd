/**
 * go-to-k/cdkd#8493: a Cloud Control rollback revert re-adding a property the
 * reverted forward update REMOVED is confirmed like an unsettled name.
 *
 * #7099's detector leaves every removal out (CloudFormation keeps some removed
 * values by design), so a removal whose write AWS applies late (#8098) is
 * recorded applied and never marked unsettled. Its revert then sends the
 * property back while the removal is still pending: the handler's own read
 * lags too, still holds the value, finds nothing to change and writes
 * nothing, and the removal lands after the rollback reported the resource
 * restored. Naming the property unsettled for the revert makes the update
 * re-send it whatever its previous side holds (`resender`) and confirm it over
 * the late-apply window (`cloud-control/late-apply-settle.ts`).
 *
 * Only a revert routed through Cloud Control pays that wait; an ordinary
 * deploy is unchanged. `Tags` merges rather than replaces and keeps its own
 * handling.
 */
import type { ResourceState } from '../../types/state.js';
import { MERGE_SEMANTICS_KEYS } from '../unsettled-convergence.js';
import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { ccUnsentRemovalReaddKeys } from '../../provisioning/cc-kept-removal-revert.js';
import { holdsOnlyReadOnlyMembers } from '../../provisioning/cc-read-only-removal-proof.js';

/** The revert's unsettled context, as `unsettledContextOf` returns it. */
interface UnsettledContext {
  unsettledProperties?: ReadonlySet<string>;
  unsettledItems?: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Whether `value` holds something: not absent, `null`, `''`, `[]` or `{}`. */
function holdsSomething(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

/**
 * The top-level keys `record`'s snapshot proves a Cloud Control read returns:
 * the snapshot was read through Cloud Control (an SDK-provisioned record's
 * comes from the SDK reader), the value holds something, the read model is
 * not recorded omitting the key, and the record does not hold the name
 * unsettled itself (its snapshot may be a read that lagged).
 */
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

/**
 * `context` plus, on a revert routed through Cloud Control, each top-level
 * name the `restored` record declares and the `forward` bag (what the
 * reverted update sent) omits, and the keys the restored snapshot proves the
 * Cloud Control read returns (`UpdateContext.restoredReadModelKeys`).
 * Unchanged otherwise, or when either bag is missing. A removal the forward
 * update never sent is not named, as AWS kept the value and there is nothing
 * to confirm (go-to-k/cdkd#8797): a measured `omitRemoval` row (the revert's
 * own `ccUnsentRemovalReaddKeys`, which `dropUnsentReadds` leaves out of its
 * patch), and a value holding read-only members only, which the update drops
 * from both sides (`dropDeclaredReadOnlyPaths`).
 */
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
