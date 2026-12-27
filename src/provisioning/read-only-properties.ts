/**
 * `undefined` (lookup failed) must stay distinct from an empty set (no read-only properties):
 * callers fail closed on it.
 */

import {
  describeTypeWithThrottleRetry,
  hasNoRegistrySchema,
  isAwsEmulatorRegistryMiss,
} from './describe-type.js';
import {
  SHAPE_MISMATCHED_GETATT_ATTRIBUTES,
  WRITABLE_GETATT_ATTRIBUTES,
} from './getatt-attributes.generated.js';
import { parseReadOnlyPropertyPointers, readOnlyPathsFromSegments } from './read-only-paths.js';
import { isThrottlingError } from '../deployment/retryable-errors.js';
import { MAX_CAUSE_CHAIN_DEPTH } from '../deployment/retryable-errors/marks.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { getLogger } from '../utils/logger.js';
import { displaySafe } from '../utils/display-safe.js';

function isDefinitiveRefusal(error: unknown): boolean {
  if (isThrottlingError(error)) return false;
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current != null; depth++) {
    const status = (current as { $metadata?: { httpStatusCode?: number } }).$metadata
      ?.httpStatusCode;
    if (status !== undefined) return status >= 400 && status < 500;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const readOnlyPropertiesCache = new Map<string, Promise<ReadOnlySchemaPaths | undefined>>();

interface ReadOnlySchemaPaths {
  readonly topLevel: ReadonlySet<string>;
  readonly paths: readonly string[];
}

const attributeNamesCache = new Map<string, ReadonlySet<string>>();

const emulatorRegistryMissTypes = new Set<string>();

export function isAwsEmulatorRegistryMissType(resourceType: string): boolean {
  return emulatorRegistryMissTypes.has(resourceType);
}

export function clearReadOnlyPropertiesCache(): void {
  emulatorRegistryMissTypes.clear();
  readOnlyPropertiesCache.clear();
  attributeNamesCache.clear();
  deployAttributeNamesCache.clear();
}

export async function getTopLevelAttributeNames(
  resourceType: string
): Promise<ReadonlySet<string> | undefined> {
  const readOnly = await getTopLevelReadOnlyProperties(resourceType);
  if (readOnly === undefined) return undefined;
  const writable = Object.hasOwn(WRITABLE_GETATT_ATTRIBUTES, resourceType)
    ? WRITABLE_GETATT_ATTRIBUTES[resourceType]
    : undefined;
  if (!writable || writable.length === 0) return readOnly;
  const cached = attributeNamesCache.get(resourceType);
  if (cached) return cached;
  const names: ReadonlySet<string> = new Set([...readOnly, ...writable]);
  attributeNamesCache.set(resourceType, names);
  return names;
}

const deployAttributeNamesCache = new Map<string, ReadonlySet<string>>();

/**
 * Deploy keeps shape-mismatched GetAtt attributes in the clear (import masks them): valid
 * templates read them.
 */
export async function getTopLevelDeployAttributeNames(
  resourceType: string
): Promise<ReadonlySet<string> | undefined> {
  const certified = await getTopLevelAttributeNames(resourceType);
  if (certified === undefined) return undefined;
  const mismatched = Object.hasOwn(SHAPE_MISMATCHED_GETATT_ATTRIBUTES, resourceType)
    ? SHAPE_MISMATCHED_GETATT_ATTRIBUTES[resourceType]
    : undefined;
  if (!mismatched || mismatched.length === 0) return certified;
  const cached = deployAttributeNamesCache.get(resourceType);
  if (cached) return cached;
  const names: ReadonlySet<string> = new Set([...certified, ...mismatched]);
  deployAttributeNamesCache.set(resourceType, names);
  return names;
}

/** The `Fn::GetAtt` attributes that are writable properties too, which needs no schema to answer. */
export function writableAttributeNames(resourceType: string): ReadonlySet<string> {
  const own = (table: Readonly<Record<string, readonly string[]>>): readonly string[] =>
    Object.hasOwn(table, resourceType) ? (table[resourceType] ?? []) : [];
  return new Set([...own(WRITABLE_GETATT_ATTRIBUTES), ...own(SHAPE_MISMATCHED_GETATT_ATTRIBUTES)]);
}

export function getTopLevelReadOnlyProperties(
  resourceType: string
): Promise<ReadonlySet<string> | undefined> {
  // Return `undefined`, not an empty set: with no schema, cdkd cannot say the type has no
  // attributes.
  if (hasNoRegistrySchema(resourceType)) {
    return Promise.resolve(undefined);
  }
  return readOnlySchemaPaths(resourceType).then((schema) => schema?.topLevel);
}

/**
 * No top-level reduction: skipping `Endpoint` for a read-only `Endpoint/Address` would hide
 * writable siblings.
 */
export function getReadOnlyPropertyPaths(
  resourceType: string
): Promise<readonly string[] | undefined> {
  if (hasNoRegistrySchema(resourceType)) {
    return Promise.resolve(undefined);
  }
  // A failed lookup uses the snapshot, not "none", or updates drop read-only members. Do not cache
  // that fallback.
  return readOnlySchemaPaths(resourceType).then(
    (schema) => schema?.paths ?? getSnapshotReadOnlyPropertyPaths(resourceType)
  );
}

export async function getReadOnlyPropertyPathsWithoutLookup(
  resourceType: string
): Promise<readonly string[] | undefined> {
  if (hasNoRegistrySchema(resourceType)) return undefined;
  const cached = readOnlyPropertiesCache.get(resourceType);
  const live = cached === undefined ? undefined : await cached.catch(() => undefined);
  return live?.paths ?? getSnapshotReadOnlyPropertyPaths(resourceType);
}

/** Load the snapshot module lazily, never at startup. */
async function getSnapshotReadOnlyPropertyPaths(
  resourceType: string
): Promise<readonly string[] | undefined> {
  return (await getSnapshotReadOnlySchemaPaths(resourceType))?.paths;
}

async function getSnapshotReadOnlySchemaPaths(
  resourceType: string
): Promise<ReadOnlySchemaPaths | undefined> {
  let snapshot: ReadonlyMap<string, ReadonlyArray<readonly string[]>>;
  try {
    snapshot = (await import('./read-only-snapshot.generated.js')).READ_ONLY_PATHS_SNAPSHOT;
  } catch {
    return undefined;
  }
  const segments = snapshot.get(resourceType);
  if (segments === undefined) return undefined;
  getLogger()
    .child('ReadOnlyProperties')
    .debug(
      `Using cdkd's bundled read-only snapshot for ${displaySafe(resourceType, { asciiOnly: true })}: ` +
        `the cloudformation:DescribeType lookup failed.`
    );
  return readOnlyPathsFromSegments(segments);
}

function readOnlySchemaPaths(resourceType: string): Promise<ReadOnlySchemaPaths | undefined> {
  const cached = readOnlyPropertiesCache.get(resourceType);
  if (cached) {
    return cached;
  }
  // Cache the recovered promise, not the raw one, or concurrent callers get a rejection.
  const entry = fetchTopLevelReadOnlyProperties(resourceType).catch(async (error) => {
    if (isAwsEmulatorRegistryMiss(error)) {
      emulatorRegistryMissTypes.add(resourceType);
      return getSnapshotReadOnlySchemaPaths(resourceType);
    }
    if (!isDefinitiveRefusal(error)) readOnlyPropertiesCache.delete(resourceType);
    const message = describeAwsFailure(error).detail;
    getLogger()
      .child('ReadOnlyProperties')
      .debug(
        `Failed to resolve read-only properties for ${displaySafe(resourceType, { asciiOnly: true })} via ` +
          `cloudformation:DescribeType (${message}).`
      );
    return undefined;
  });
  readOnlyPropertiesCache.set(resourceType, entry);
  return entry;
}

async function fetchTopLevelReadOnlyProperties(resourceType: string): Promise<ReadOnlySchemaPaths> {
  const logger = getLogger().child('ReadOnlyProperties');
  const response = await describeTypeWithThrottleRetry(resourceType);

  // A response with no Schema is a successful lookup of "no read-only properties", not a failure.
  const parsed = readOnlyPathsFromSegments(
    response.Schema
      ? parseReadOnlyPropertyPointers(
          (JSON.parse(response.Schema) as { readOnlyProperties?: unknown }).readOnlyProperties
        )
      : []
  );

  logger.debug(
    `Resolved ${parsed.topLevel.size} top-level read-only properties for ${displaySafe(resourceType, { asciiOnly: true })}` +
      (parsed.topLevel.size > 0 ? `: ${[...parsed.topLevel].join(', ')}` : '')
  );
  return parsed;
}
