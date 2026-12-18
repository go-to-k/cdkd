/**
 * go-to-k/cdkd#8610: `cdkd drift`'s comparison of a record's UNSETTLED keys
 * (`ResourceState.unsettledProperties`) against the record itself.
 *
 * An unsettled key is one AWS may not hold as the record says: a failed
 * update's (#5380), a Cloud Control success not seen applied (#8098), or an
 * update whose read right after it still showed the previous value
 * (`deployment/deploy-engine/observed-capture-unapplied.ts`). The observed
 * baseline of such a record is the read AWS answered, so comparing the live
 * resource against it alone reports no drift while the record and AWS
 * disagree. Each unsettled key the observed comparison found no change under
 * is compared here against the record's `properties` too, through the SAME
 * comparator the capture and the deploy's convergence use
 * (`sentValueUnheld`), and a key AWS does not hold becomes a drifted change
 * whose state side is the record's value. A change the observed comparison
 * found stays, even when AWS has since taken the record's value: dropping it
 * could hide an out-of-band change to a member the record does not declare,
 * and `--accept` or the next deploy's convergence refreshes the baseline.
 * Pure: the readback is drift's own.
 */
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { unsettledPropertiesOf } from '../../../state/unsettled-properties.js';
import { comparableRecordedValue } from '../../../deployment/deploy-engine/observed-capture-unapplied.js';
import {
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
} from '../../../deployment/unsettled-convergence.js';

/** Whether `change` is at `key` or under it. */
function underKey(change: PropertyDrift, key: string): boolean {
  return (
    change.path === key || change.path.startsWith(`${key}.`) || change.path.startsWith(`${key}[`)
  );
}

/**
 * `changes` ({@link computeDriftChanges}' observed comparison) plus one change
 * at each of the record's unsettled keys AWS does not hold as the record says
 * and no change already covers. Only keys the record declares and the read
 * returns, for a record compared against an observed baseline (without one,
 * drift compares `properties` already). A value carrying a reference or a
 * mask is left to the observed comparison; a hook that throws adds nothing.
 */
export async function withUnsettledRecordChanges(args: {
  resource: ResourceState;
  provider: ResourceProvider;
  aws: Record<string, unknown>;
  changes: readonly PropertyDrift[];
}): Promise<PropertyDrift[]> {
  const { resource, provider, aws, changes } = args;
  const properties = resource.properties;
  if (resource.observedProperties === undefined || properties === undefined) return [...changes];
  const keys = [...unsettledPropertiesOf(resource)]
    .filter(
      (key) =>
        Object.hasOwn(properties, key) &&
        Object.hasOwn(aws, key) &&
        comparableRecordedValue(properties[key]) &&
        comparableRecordedValue(aws[key]) &&
        !changes.some((c) => underKey(c, key))
    )
    .sort();
  if (keys.length === 0) return [...changes];
  try {
    const cmp = await sentValueComparator(provider, resource.resourceType);
    const sent = sentDesiredOf(cmp, properties);
    const added = keys
      .filter((key) => sentValueUnheld(cmp, key, properties, sent, aws))
      .map((key) => ({ path: key, stateValue: properties[key], awsValue: aws[key] }));
    return [...changes, ...added];
  } catch {
    return [...changes];
  }
}
