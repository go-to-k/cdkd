/**
 * Keep a key CloudFormation IGNORES off the Cloud Control route (issue
 * [#7587](https://github.com/go-to-k/cdkd/issues/7587)).
 *
 * A key the schema snapshot does not know routes its resource through Cloud
 * Control (#3713), which applies a property AWS published since the snapshot
 * and refuses any other key. On `CFN_IGNORED_UNDECLARED_TYPES` CloudFormation
 * does not refuse such a key: it ignores it and the deploy succeeds. So a
 * typo or `addPropertyOverride` key there failed under cdkd only.
 *
 * Telling the two apart needs the live registry schema, so this pre-flight
 * pass reads it (`cloudformation:DescribeType`, at most one call per such
 * type, none on a deploy without such a key) and records each key the live
 * schema lacks too ({@link recordCfnIgnoredProperties}). The routing predicate
 * then leaves the resource on its SDK provider, and the SDK-route warn says
 * the key will not reach AWS. A key the live schema HAS keeps the Cloud
 * Control route, and a failed read records nothing (today's route).
 *
 * Only keys that would ROUTE are read: a key the state record already holds
 * unchanged stays on the SDK route without this pass. A raw value still
 * holding an intrinsic counts as changed (its resolved value may differ from
 * the record), at the cost of one call.
 *
 * A resource that routes through Cloud Control for another reason (another
 * SDK-unwired key, a sticky `cc-api` record) leaves the key out of what it
 * sends Cloud Control instead (`cloud-control/cfn-ignored-keys.ts`, #7594).
 */
import {
  liveRegistrySchemaProperties,
  type LiveSchemaProperties,
} from './undeclared-properties.js';
import { CFN_IGNORED_UNDECLARED_TYPES } from './undeclared-properties-measured.js';
import { findRoutableUnrecognizedProperties } from './property-coverage.js';
import { resolvesToNoValue } from './top-level-required.js';
import { recordCfnIgnoredProperties } from './cfn-ignored-registry.js';

/**
 * Read the live registry schema for each `CFN_IGNORED_UNDECLARED_TYPES` type
 * holding a route-driving unrecognized key, and record the keys it lacks.
 * Never throws: every failure is a doubt that keeps today's route.
 */
export async function resolveCfnIgnoredProperties(
  resources: Iterable<{
    resourceType: string;
    properties: Record<string, unknown> | undefined;
    previousProperties?: Record<string, unknown> | undefined;
  }>,
  conditions: Readonly<Record<string, boolean>> | undefined,
  allowedKeys: ReadonlySet<string>,
  liveSchemaProperties: LiveSchemaProperties = liveRegistrySchemaProperties
): Promise<void> {
  const candidates = new Map<string, Set<string>>();
  for (const { resourceType, properties, previousProperties } of resources) {
    if (!CFN_IGNORED_UNDECLARED_TYPES.has(resourceType)) continue;
    const keys = findRoutableUnrecognizedProperties(
      resourceType,
      properties,
      allowedKeys,
      previousProperties,
      { unresolvedAs: 'changed' }
    ).filter((key) => !resolvesToNoValue(properties?.[key], conditions));
    if (keys.length === 0) continue;
    const set = candidates.get(resourceType) ?? new Set<string>();
    for (const key of keys) set.add(key);
    candidates.set(resourceType, set);
  }
  await Promise.all(
    [...candidates].map(async ([resourceType, keys]) => {
      const live = await liveSchemaProperties(resourceType);
      if (live === undefined) return;
      recordCfnIgnoredProperties(
        resourceType,
        [...keys].filter((key) => !live.has(key))
      );
    })
  );
}
