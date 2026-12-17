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

/** The revert's unsettled context, as `unsettledContextOf` returns it. */
interface UnsettledContext {
  unsettledProperties?: ReadonlySet<string>;
  unsettledItems?: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * `context` plus each top-level name the `restored` record declares and the
 * `forward` bag (what the reverted update sent) omits, when the revert goes
 * through Cloud Control. Unchanged otherwise, or when either bag is missing.
 */
export function withForwardRemovals<C extends UnsettledContext>(
  context: C,
  restored: ResourceState['properties'] | undefined,
  forward: ResourceState['properties'] | undefined,
  revertVia: string | undefined
): C {
  if (revertVia !== 'cc-api' || restored == null || forward == null) return context;
  const removed = Object.keys(restored).filter(
    (name) => !MERGE_SEMANTICS_KEYS.has(name) && restored[name] != null && forward[name] == null
  );
  if (removed.length === 0) return context;
  return {
    ...context,
    unsettledProperties: new Set([...(context.unsettledProperties ?? []), ...removed]),
  };
}
