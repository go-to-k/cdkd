/**
 * On CFN_IGNORED_UNDECLARED_TYPES, CloudFormation ignores an unknown property key and the deploy
 * succeeds.
 */
import {
  liveRegistrySchemaProperties,
  type LiveSchemaProperties,
} from './undeclared-properties.js';
import { CFN_IGNORED_UNDECLARED_TYPES } from './undeclared-properties-measured.js';
import { findRoutableUnrecognizedProperties } from './property-coverage.js';
import { resolvesToNoValue } from './top-level-required.js';
import { recordCfnIgnoredProperties } from './cfn-ignored-registry.js';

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
