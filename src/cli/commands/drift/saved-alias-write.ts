import { calculateResourceDrift } from '../../../analyzer/drift-calculator.js';
import { comparableRecordedValue } from '../../../deployment/deploy-engine/observed-capture-unapplied.js';
import type { ResourceProvider } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';

const KMS_ALIAS = /^(arn:[^:]+:kms:[^:]*:[^:]*:)?alias\/./;
const KMS_KEY = /^(arn:[^:]+:kms:[^:]*:[^:]*:key\/)?[0-9a-z-]{36}$/;

/**
 * Whether the saved read holds what the deploy sent for `key`, except that AWS answers a KMS alias
 * with its key. A deploy looks no alias up, so it notes such a key as not shown; here the provider
 * asks KMS which key the alias names.
 */
export async function savedKeyIsSentAlias(
  record: ResourceState,
  key: string,
  provider: ResourceProvider
): Promise<boolean> {
  const { resourceType, properties = {} } = record;
  const [sent, read] = [properties[key], record.observedProperties?.[key]];
  if (
    provider.canonicalizeDriftPair === undefined ||
    record.observedCaptureMissed === true ||
    !comparableRecordedValue(sent) ||
    !comparableRecordedValue(read)
  ) {
    return false;
  }
  const changes = (a: Record<string, unknown>, b: Record<string, unknown>) =>
    calculateResourceDrift(a, b, {
      resourceType,
      unorderedPaths: provider.getDriftUnorderedPaths?.(resourceType) ?? [],
      declaredProperties: properties,
      // A member only the read holds may be one the deploy dropped.
      unionWalkObjects: true,
    });
  const differing = changes({ [key]: sent }, { [key]: read });
  const isAlias = differing.every(
    ({ stateValue, awsValue }) =>
      typeof stateValue === 'string' &&
      KMS_ALIAS.test(stateValue) &&
      typeof awsValue === 'string' &&
      KMS_KEY.test(awsValue)
  );
  if (differing.length === 0 || !isAlias) return false;
  try {
    const pair = await provider.canonicalizeDriftPair(
      resourceType,
      { [key]: sent },
      { [key]: read },
      properties
    );
    return changes({ [key]: pair.baseline[key] }, { [key]: pair.aws[key] }).length === 0;
  } catch {
    return false;
  }
}
