/**
 * CloudFormation ignores these unknown keys, Cloud Control rejects them: omit from what is sent,
 * keep in the record.
 */
import { getPropertyCoverage, findUnrecognizedProperties } from '../property-coverage.js';
import { CFN_IGNORED_UNDECLARED_TYPES } from '../undeclared-properties-measured.js';
import {
  isCfnIgnoredProperty,
  isLiveSchemaProperty,
  recordCfnIgnoredProperties,
  recordLiveSchemaProperties,
} from '../cfn-ignored-registry.js';
import {
  liveRegistrySchemaProperties,
  type LiveSchemaProperties,
} from '../undeclared-properties.js';
import { safeMsg } from '../../utils/display-safe.js';

export async function cfnIgnoredKeysOf(
  resourceType: string,
  bags: ReadonlyArray<Record<string, unknown> | undefined>,
  liveSchemaProperties: LiveSchemaProperties = liveRegistrySchemaProperties
): Promise<ReadonlySet<string>> {
  if (!CFN_IGNORED_UNDECLARED_TYPES.has(resourceType)) return new Set();
  const readOnly = getPropertyCoverage(resourceType)?.readOnly;
  const candidates = new Set<string>();
  for (const bag of bags) {
    for (const key of findUnrecognizedProperties(resourceType, bag)) {
      if (readOnly?.has(key) !== true) candidates.add(key);
    }
  }
  const unconfirmed = [...candidates].filter(
    (key) => !isCfnIgnoredProperty(resourceType, key) && !isLiveSchemaProperty(resourceType, key)
  );
  if (unconfirmed.length > 0) {
    const live = await liveSchemaProperties(resourceType);
    if (live !== undefined) {
      recordCfnIgnoredProperties(
        resourceType,
        unconfirmed.filter((key) => !live.has(key))
      );
      recordLiveSchemaProperties(
        resourceType,
        unconfirmed.filter((key) => live.has(key))
      );
    }
  }
  return new Set([...candidates].filter((key) => isCfnIgnoredProperty(resourceType, key)));
}

export function withoutKeys(
  bag: Record<string, unknown>,
  keys: ReadonlySet<string>
): Record<string, unknown> {
  if (keys.size === 0) return bag;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(bag)) {
    if (!keys.has(key)) out[key] = value;
  }
  return out;
}

export function cfnIgnoredKeysWarning(
  logicalId: string,
  resourceType: string,
  desired: Record<string, unknown>,
  keys: ReadonlySet<string>
): string | undefined {
  const dropped = [...keys].filter((key) => Object.hasOwn(desired, key)).sort();
  if (dropped.length === 0) return undefined;
  const one = dropped.length === 1;
  return (
    safeMsg`${logicalId} (${resourceType}): ${one ? 'a property' : 'properties'} will NOT ` +
    safeMsg`reach AWS — the deploy will still report success. ${dropped.join(', ')} ` +
    `${one ? 'is' : 'are'} in neither cdkd's CFn schema snapshot nor this type's live ` +
    `CloudFormation registry schema. CloudFormation ignores such a key on this type and ` +
    `Cloud Control would refuse it, so cdkd leaves ${one ? 'it' : 'them'} out of what it ` +
    `sends Cloud Control; remove ${one ? 'it' : 'them'}.`
  );
}
