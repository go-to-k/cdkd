/**
 * A re-add of a key a CC removal may still undo must be confirmed: AWS can apply the removal late,
 * after the add wrote nothing.
 */
import type { ResourceState } from '../../../types/state.js';
import { MERGE_SEMANTICS_KEYS } from '../../unsettled-convergence.js';
import { snapshotReadModelKeys } from '../../rollback-executor/forward-removals.js';
import { recordedUnsettledValues } from '../../../state/unsettled-properties.js';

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
  const recordedValues = recordedUnsettledValues(
    record.properties,
    unsettled,
    record.awsReadRecordedKeys
  );
  const valuesContext =
    recordedValues === undefined ? {} : { unsettledRecordedValues: recordedValues };
  if (route !== 'cc-api') return { unsettled, context: valuesContext };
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
