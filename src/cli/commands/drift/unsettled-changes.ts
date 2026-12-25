/**
 * Keep an observed change even if AWS now matches the record: dropping it could hide an
 * out-of-band change to an undeclared member.
 */
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import { unsettledPropertiesOf } from '../../../state/unsettled-properties.js';
import { comparableRecordedValue } from '../../../deployment/deploy-engine/observed-capture-unapplied.js';
import { withoutUntouchedListEntries } from '../../../deployment/deploy-engine/untouched-list-entries.js';
import {
  sentDesiredOf,
  sentValueComparator,
  sentValueUnheld,
} from '../../../deployment/unsettled-convergence.js';

function underKey(change: PropertyDrift, key: string): boolean {
  return (
    change.path === key || change.path.startsWith(`${key}.`) || change.path.startsWith(`${key}[`)
  );
}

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
    const cmp = await sentValueComparator(
      provider,
      resource.resourceType,
      resource.physicalId,
      properties
    );
    const sent = sentDesiredOf(cmp, properties);
    const added = keys
      .filter((key) =>
        sentValueUnheld(
          cmp,
          key,
          properties,
          sent,
          withoutUntouchedListEntries(
            resource.resourceType,
            key,
            aws,
            resource.observedProperties ?? {},
            properties
          )
        )
      )
      .map((key) => ({ path: key, stateValue: properties[key], awsValue: aws[key] }));
    return [...changes, ...added];
  } catch {
    return [...changes];
  }
}
