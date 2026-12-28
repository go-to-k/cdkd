import type { DescribeTypeCommandOutput } from '@aws-sdk/client-cloudformation';
import {
  hasNoRegistrySchema,
  isAwsEmulatorRegistryMiss,
  reportAwsEmulatorRegistryMiss,
  scheduleDescribeType,
} from './describe-type.js';
import { describeTypeRemedy } from './describe-type-remedy.js';
import { BackgroundTaskCancelledError, type ScheduledTask } from '../utils/concurrency-limiter.js';
import { parseCreateOnlyPropertyPointers } from './create-only-paths.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from './create-only-snapshot.generated.js';
import { NO_UPDATE_HANDLER_TYPES } from './handler-timeouts.generated.js';
import { SPEC_REPLACEMENT_PATHS } from '../analyzer/replacement-rules/spec-replacement-properties.generated.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { withoutInPlaceTags } from './in-place-tag-types.js';
import { getLogger } from '../utils/logger.js';
import { parseJsonNamingNoBody } from '../utils/json-parse-failure.js';
import { safeMsg } from '../utils/display-safe.js';

const createOnlyPropertiesCache = new Map<string, Promise<ReadonlyArray<readonly string[]>>>();

const inFlightLookups = new Map<string, InFlightLookup>();

/**
 * Never cleared by a later success: the diff may already have classified the change using the
 * fallback.
 */
const fellBackTypes = new Set<string>();

export function createOnlyLookupFellBack(resourceType: string): boolean {
  return fellBackTypes.has(resourceType);
}

const noUpdateHandlerTypes = new Set<string>();

/** Known only once the type's create-only paths were looked up. */
export function hasNoUpdateHandler(resourceType: string): boolean {
  return noUpdateHandlerTypes.has(resourceType);
}

interface InFlightLookup {
  readonly scheduled: ScheduledTask<DescribeTypeCommandOutput>;
  awaited: boolean;
}

export function clearCreateOnlyPropertiesCache(): void {
  createOnlyPropertiesCache.clear();
  inFlightLookups.clear();
  fellBackTypes.clear();
  noUpdateHandlerTypes.clear();
}

export function getCreateOnlyPropertyPaths(
  resourceType: string
): Promise<ReadonlyArray<readonly string[]>> {
  return lookupCreateOnlyPropertyPaths(resourceType, false);
}

export function cachedCreateOnlyPropertyPaths(
  resourceType: string
): Promise<ReadonlyArray<readonly string[]>> | undefined {
  if (hasNoRegistrySchema(resourceType)) return Promise.resolve([]);
  // Settled entries only: an in-flight background lookup can be cancelled and answer [], which
  // would read as "no create-only path".
  if (inFlightLookups.has(resourceType)) return undefined;
  const cached = createOnlyPropertiesCache.get(resourceType);
  if (cached !== undefined) return cached;
  const snapshot = CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType);
  return snapshot === undefined
    ? undefined
    : Promise.resolve(withSpecReplacementPaths(resourceType, snapshot));
}

export interface CreateOnlyPrefetch {
  cancel(): void;
}

/**
 * The owner must cancel() when done, or an unfinished background lookup (throttle backoff) delays
 * command completion.
 */
export function prefetchCreateOnlyPropertyPaths(
  resourceTypes: Iterable<string>
): CreateOnlyPrefetch {
  const started: Array<[string, InFlightLookup]> = [];
  for (const type of new Set(resourceTypes)) {
    if (hasNoRegistrySchema(type) || createOnlyPropertiesCache.has(type)) continue;
    void lookupCreateOnlyPropertyPaths(type, true).catch(() => {});
    const lookup = inFlightLookups.get(type);
    if (lookup) started.push([type, lookup]);
  }
  return {
    cancel: () => {
      // Newest first: withdrawing a running call frees a slot, which would start a still-queued
      // call of this prefetch.
      for (const [type, lookup] of started.splice(0).reverse()) {
        if (inFlightLookups.get(type) !== lookup || !lookup.scheduled.cancel()) continue;
        // Drop synchronously so a later lookup starts afresh instead of joining the withdrawn
        // call.
        inFlightLookups.delete(type);
        createOnlyPropertiesCache.delete(type);
      }
    },
  };
}

export function templateResourceTypes(resources: unknown): string[] {
  if (resources === null || typeof resources !== 'object') return [];
  const types = new Set<string>();
  for (const resource of Object.values(resources as Record<string, unknown>)) {
    if (resource === null || typeof resource !== 'object') continue;
    const type = (resource as { Type?: unknown }).Type;
    if (typeof type === 'string') types.add(type);
  }
  return [...types];
}

function lookupCreateOnlyPropertyPaths(
  resourceType: string,
  background: boolean
): Promise<ReadonlyArray<readonly string[]>> {
  if (hasNoRegistrySchema(resourceType)) {
    return Promise.resolve([]);
  }
  const cached = createOnlyPropertiesCache.get(resourceType);
  if (cached) {
    const inFlight = inFlightLookups.get(resourceType);
    if (!background && inFlight) {
      inFlight.awaited = true;
      inFlight.scheduled.promote();
    }
    return cached;
  }
  const scheduled = scheduleDescribeType(resourceType, { background });
  const lookup: InFlightLookup = { scheduled, awaited: !background };
  inFlightLookups.set(resourceType, lookup);
  const entry: Promise<ReadonlyArray<readonly string[]>> = scheduled.promise
    .then((response) => {
      if (response.ProvisioningType === 'IMMUTABLE') noUpdateHandlerTypes.add(resourceType);
      else noUpdateHandlerTypes.delete(resourceType);
      return parseCreateOnlyResponse(resourceType, response.Schema);
    })
    .catch((error: unknown) => {
      if (error instanceof BackgroundTaskCancelledError) return [];
      if (createOnlyPropertiesCache.get(resourceType) === entry) {
        createOnlyPropertiesCache.delete(resourceType);
      }
      return fallBackToSnapshot(resourceType, error, lookup.awaited);
    })
    .finally(() => {
      if (inFlightLookups.get(resourceType) === lookup) {
        inFlightLookups.delete(resourceType);
      }
    });
  createOnlyPropertiesCache.set(resourceType, entry);
  return entry;
}

function fallBackToSnapshot(
  resourceType: string,
  error: unknown,
  awaited: boolean
): ReadonlyArray<readonly string[]> {
  const snapshot = CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType);
  if (NO_UPDATE_HANDLER_TYPES.has(resourceType)) noUpdateHandlerTypes.add(resourceType);
  if (isAwsEmulatorRegistryMiss(error)) {
    if (awaited) {
      reportAwsEmulatorRegistryMiss(
        resourceType,
        snapshot
          ? "create-only properties come from cdkd's bundled schema snapshot"
          : 'replacement uses the registry-only classification'
      );
    }
    return withSpecReplacementPaths(resourceType, snapshot ?? []);
  }
  if (awaited) fellBackTypes.add(resourceType);
  const message = describeAwsFailure(error).detail;
  const child = getLogger().child('CreateOnlyProperties');
  const report = (line: string): void => (awaited ? child.warn(line) : child.debug(line));
  if (snapshot) {
    report(
      `Failed to resolve create-only properties for ${resourceType} via ` +
        `cloudformation:DescribeType (${message}). Falling back to cdkd's bundled schema ` +
        `snapshot for this resource — it can lag AWS's current schema, so a property AWS ` +
        `has since made updatable may be classified as a replacement. ` +
        `${describeTypeRemedy(error, 'to use the live schema')}.`
    );
    return withSpecReplacementPaths(resourceType, snapshot);
  }
  report(
    `Failed to resolve create-only properties for ${resourceType} via ` +
      `cloudformation:DescribeType (${message}). Falling back to the registry-only ` +
      `replacement classification for this resource — an immutable-property change ` +
      `may be mis-classified as an in-place update. ` +
      `${describeTypeRemedy(error, 'to enable schema-driven replacement detection')}.`
  );
  return withSpecReplacementPaths(resourceType, []);
}

/** Rows must never name a property a hand rule decides: some readers consult no hand rule. */
export function withSpecReplacementPaths(
  resourceType: string,
  paths: ReadonlyArray<readonly string[]>
): ReadonlyArray<readonly string[]> {
  paths = withoutInPlaceTags(resourceType, paths);
  const extra = SPEC_REPLACEMENT_PATHS.get(resourceType);
  if (extra === undefined) return paths;
  const seen = new Set(paths.map((path) => JSON.stringify(path)));
  return [...paths, ...extra.filter((path) => !seen.has(JSON.stringify(path)))];
}

export function createOnlyChangeRequiresReplacement(
  createOnlyPaths: ReadonlyArray<readonly string[]>,
  topLevelKey: string,
  oldValue: unknown,
  newValue: unknown,
  valuesEqual: (a: unknown, b: unknown) => boolean
): boolean {
  for (const path of createOnlyPaths) {
    if (path[0] !== topLevelKey) continue;
    if (path.length === 1) return true;

    const oldSub = valueAtPath(oldValue, path.slice(1));
    const newSub = valueAtPath(newValue, path.slice(1));
    if (!oldSub.resolved || !newSub.resolved) return true;
    if (!valuesEqual(oldSub.value, newSub.value)) return true;
  }
  return false;
}

export function valueAtPath(
  value: unknown,
  segments: readonly string[]
): { resolved: boolean; value?: unknown } {
  let current: unknown = value;
  for (const segment of segments) {
    if (segment === '*') return { resolved: false };
    if (current === undefined || current === null) return { resolved: true, value: undefined };
    if (typeof current !== 'object' || Array.isArray(current)) return { resolved: false };
    // Do not descend into an unresolved intrinsic: undefined === undefined would turn a
    // replacement into an in-place update.
    if (isIntrinsicShaped(current)) return { resolved: false };
    current = (current as Record<string, unknown>)[segment];
  }
  return { resolved: true, value: current };
}

export function isIntrinsicShaped(value: object): boolean {
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

function parseRegistrySchema(resourceType: string, schema: string): unknown {
  return parseJsonNamingNoBody(schema, 'the DescribeType schema', (line) =>
    getLogger()
      .child('CreateOnlyProperties')
      .debug(safeMsg`${resourceType}: ${line}`)
  );
}

function parseCreateOnlyResponse(
  resourceType: string,
  schema: string | undefined
): ReadonlyArray<readonly string[]> {
  const result = schema
    ? parseCreateOnlyPropertyPointers(
        (parseRegistrySchema(resourceType, schema) as { createOnlyProperties?: unknown })
          .createOnlyProperties
      )
    : [];
  getLogger()
    .child('CreateOnlyProperties')
    .debug(
      `Resolved ${result.length} create-only property paths for ${resourceType}` +
        (result.length > 0 ? `: ${result.map((p) => p.join('.')).join(', ')}` : '')
    );
  return withSpecReplacementPaths(resourceType, result);
}
