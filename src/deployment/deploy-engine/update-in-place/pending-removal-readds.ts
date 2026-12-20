/**
 * go-to-k/cdkd#8509: a Cloud Control deploy re-adding a property an earlier
 * deploy's removal may still undo is confirmed like an unsettled name.
 *
 * #7099's detector leaves a removal out (CloudFormation keeps some removed
 * values by design), so a removal whose write AWS applies late (#8098) is
 * recorded applied while the snapshot captured right after it still holds the
 * value. A deploy re-adding the property before the removal lands sends an
 * `add` the handler's lagging read-modify-write finds already applied: it
 * writes nothing, the removal lands, and state records the property set
 * while AWS has none.
 *
 * The evidence is the record itself, with no AWS call: the template declares
 * a key the removing update's capture listed as still shown
 * (`ResourceState.ccRemovalShownKeys`, `deploy-engine/removal-shown-keys.ts`)
 * and the record's Cloud Control snapshot still holds (`snapshotReadModelKeys`).
 * A key AWS held by default or out of band before the template first declared
 * it is in no such list. Only then is the key named unsettled, so the update
 * re-sends it and confirms it over the late-apply window, reading the key
 * missing as not held (`UpdateContext.restoredReadModelKeys`). Only that
 * re-add waits; an ordinary deploy pays nothing.
 */
import type { ResourceState } from '../../../types/state.js';
import { MERGE_SEMANTICS_KEYS } from '../../unsettled-convergence.js';
import { snapshotReadModelKeys } from '../../rollback-executor/forward-removals.js';
import { recordedUnsettledValues } from '../../../state/unsettled-properties.js';

/**
 * `unsettled` plus each such re-added key on a Cloud Control update, and the
 * context naming the keys whose absence is not held. Unchanged otherwise.
 * The context also carries the record's value of each unsettled name
 * (go-to-k/cdkd#8724, `recordedUnsettledValues`), which the Cloud Control
 * re-send reads to remove a nested member the template dropped.
 */
export function withPendingRemovalReadds(
  unsettled: ReadonlySet<string>,
  record: ResourceState,
  desired: Readonly<Record<string, unknown>>,
  route: string | undefined
): {
  unsettled: ReadonlySet<string>;
  context: {
    restoredReadModelKeys?: ReadonlySet<string>;
    unsettledRecordedValues?: Readonly<Record<string, unknown>> | undefined;
  };
} {
  if (route !== 'cc-api') return { unsettled, context: {} };
  const recordedValues = recordedUnsettledValues(
    record.properties,
    unsettled,
    record.awsReadRecordedKeys
  );
  const valuesContext =
    recordedValues === undefined ? {} : { unsettledRecordedValues: recordedValues };
  const recorded = record.properties ?? {};
  const readKeys = snapshotReadModelKeys(record);
  const shown = new Set(record.ccRemovalShownKeys ?? []);
  const readds = [...readKeys].filter(
    (name) =>
      shown.has(name) &&
      !MERGE_SEMANTICS_KEYS.has(name) &&
      desired[name] != null &&
      recorded[name] == null
  );
  if (readds.length === 0) return { unsettled, context: valuesContext };
  return {
    unsettled: new Set([...unsettled, ...readds]),
    context: { ...valuesContext, restoredReadModelKeys: new Set(readds) },
  };
}
