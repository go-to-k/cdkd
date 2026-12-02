/**
 * Keep a key CloudFormation IGNORES out of what Cloud Control is sent (issue
 * [#7594](https://github.com/go-to-k/cdkd/issues/7594)).
 *
 * On `CFN_IGNORED_UNDECLARED_TYPES` CloudFormation ignores a top-level key
 * the type does not have and deploys (measured, #7573 / #7587), while Cloud
 * Control refuses it (`extraneous key [...] is not permitted`). #7587 keeps
 * such a resource on its SDK provider, but one that routes through Cloud
 * Control for ANOTHER reason (an SDK-unwired key such as a log group's
 * `ResourcePolicyDocument`, a sticky `provisionedBy: 'cc-api'` record) still
 * sent the key. The Cloud Control create leaves it out of the desired state
 * and the update out of BOTH sides of the patch, so adding, changing or
 * removing it sends nothing for it.
 *
 * The RECORD keeps the template's bag, key included, as the SDK route does
 * (#7587): CloudFormation's stack records the template too, and a record
 * matching the template is what makes the next deploy diff clean.
 *
 * A key counts only once the type's LIVE registry schema lacks it (a property
 * AWS published since cdkd's snapshot still reaches Cloud Control). The deploy
 * pre-flight already confirmed every key that would route; any other candidate
 * (a recorded key held unchanged, one only the previous side holds) is checked
 * here with one `DescribeType`, which only such a resource on such a type pays.
 * A failed read confirms nothing: the key is sent, as before.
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

/**
 * The top-level keys of `bags` on `resourceType` that CloudFormation ignores
 * and Cloud Control refuses, confirmed against the live registry schema. Empty
 * (and no call) on any other type or when no bag holds an unrecognized key.
 */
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
  // A key either answer already settled (this region) costs no second read.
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

/** A shallow copy of `bag` without `keys`. */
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

/**
 * The warn for the keys of `desired` left out of a Cloud Control call, or
 * `undefined` when the desired bag holds none.
 */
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
