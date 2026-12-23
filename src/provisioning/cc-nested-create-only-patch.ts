/**
 * Cloud Control applies patches to its read model, so a whole-object write drops AWS-filled
 * create-only/read-only members and is refused; carry them.
 */

import { isDeepStrictEqual } from 'node:util';
import type { UpdateContext } from '../types/resource.js';
import type { JsonPatchOp } from './json-patch-generator.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from './create-only-snapshot.generated.js';
import { parsePointer } from './cc-patch-model.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function topLevelKeyOf(op: JsonPatchOp): string | undefined {
  if (op.op !== 'add' && op.op !== 'replace') return undefined;
  const pointer = op.path.slice(1);
  if (!op.path.startsWith('/') || pointer.includes('/')) return undefined;
  return pointer.replace(/~1/g, '/').replace(/~0/g, '~');
}

export function writesTopLevelObject(patch: readonly JsonPatchOp[]): boolean {
  return patch.some(
    (op) => REMOVED_HOLDERS.has(op) || (topLevelKeyOf(op) !== undefined && isPlainObject(op.value))
  );
}

/**
 * Removals of an object that holds create-only members the template never declared. Keyed by the op
 * object: a copy of the op carries no mark.
 */
const REMOVED_HOLDERS = new WeakMap<object, readonly string[]>();

function isUnder(path: readonly string[], parent: readonly string[]): boolean {
  return path.length > parent.length && parent.every((segment, i) => path[i] === segment);
}

type RecordedValues = Pick<
  UpdateContext,
  'unsettledProperties' | 'unsettledRecordedValues' | 'unsettledForwardValues'
>;

/** What AWS leaves beside the create-only members after the removal, measured on real AWS. */
const REMOVED_HOLDER_DEFAULTS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'AWS::MSK::Cluster': { EncryptionInfo: { EncryptionInTransit: { ClientBroker: 'TLS' } } },
};

/** Whether `live` holds only create-only members and measured defaults: the removal took effect. */
export function showsRemovedHolder(resourceType: string, name: string, live: unknown): boolean {
  const under = (CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).filter(
    (path) => path.length > 1 && path[0] === name && !path.includes('*')
  );
  if (under.length === 0 || !isPlainObject(live)) return false;
  const defaults = Object.hasOwn(REMOVED_HOLDER_DEFAULTS, resourceType)
    ? REMOVED_HOLDER_DEFAULTS[resourceType]![name]
    : undefined;
  const settled = (value: unknown, path: readonly string[], fallback: unknown): boolean => {
    if (under.some((entry) => isDeepStrictEqual(entry.slice(1), path))) return true;
    if (!isPlainObject(value)) return value === undefined || isDeepStrictEqual(value, fallback);
    return Object.entries(value).every(([key, member]) =>
      settled(member, [...path, key], isPlainObject(fallback) ? fallback[key] : undefined)
    );
  };
  return settled(live, [], defaults);
}

/**
 * AWS fills create-only members in, so Cloud Control refuses the plain removal; CloudFormation's
 * request never holds them. A declared one is left alone: removing it replaces the resource.
 */
function markRemovedHolder(
  op: JsonPatchOp,
  previous: Record<string, unknown>,
  resourceType: string,
  context: RecordedValues | undefined
): JsonPatchOp {
  const tokens = parsePointer(op.path);
  if (tokens === undefined || tokens.length === 0) return op;
  const under = (CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType) ?? []).filter((path) =>
    isUnder(path, tokens)
  );
  if (under.length === 0) return op;
  // After a failed update the previous side holds what AWS answers, not what a template declared.
  const key = tokens[0]!;
  const declared = context?.unsettledProperties?.has(key)
    ? [context.unsettledForwardValues, context.unsettledRecordedValues].find(
        (bag) => bag !== undefined && Object.hasOwn(bag, key)
      )
    : previous;
  if (under.some((path) => path.includes('*') || valueAt(declared, path) !== undefined)) return op;
  const marked = { ...op };
  REMOVED_HOLDERS.set(marked, tokens);
  return marked;
}

function omitsThroughObjects(root: Record<string, unknown>, path: readonly string[]): boolean {
  let node: Record<string, unknown> = root;
  for (const segment of path) {
    if (!Object.hasOwn(node, segment)) return true;
    const next = node[segment];
    if (!isPlainObject(next)) return false;
    node = next;
  }
  return false;
}

function valueAt(root: unknown, path: readonly string[]): unknown {
  let node = root;
  for (const segment of path) {
    if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

export function nestedCreateOnlyGaps(
  patch: readonly JsonPatchOp[],
  createOnlyPaths: ReadonlyArray<readonly string[]>
): string[][] {
  const gaps: string[][] = [];
  for (const op of patch) {
    const holder = REMOVED_HOLDERS.get(op);
    if (holder !== undefined) {
      gaps.push(...createOnlyPaths.filter((path) => isUnder(path, holder)).map((p) => [...p]));
      continue;
    }
    const key = topLevelKeyOf(op);
    if (key === undefined || !isPlainObject(op.value)) continue;
    for (const path of createOnlyPaths) {
      if (path.length < 2 || path[0] !== key) continue;
      if (omitsThroughObjects(op.value, path.slice(1))) gaps.push([...path]);
    }
  }
  return gaps;
}

function firstAbsentIndex(root: Record<string, unknown>, path: readonly string[]): number {
  let node: Record<string, unknown> = root;
  for (let i = 0; i < path.length; i++) {
    const segment = path[i]!;
    if (!Object.hasOwn(node, segment)) return i;
    const next = node[segment];
    if (!isPlainObject(next)) return -1;
    node = next;
  }
  return -1;
}

/**
 * Add entries only after a CloudFormation A/B measurement of the removal; the schema cannot tell,
 * and `{}` is not a general substitute.
 */
export const REMOVED_OBJECT_CARRY: Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>
> = {
  'AWS::Athena::WorkGroup': {
    'WorkGroupConfiguration.EngineVersion': { SelectedEngineVersion: 'AUTO' },
  },
  'AWS::Lightsail::Container': {
    PrivateRegistryAccess: { EcrImagePullerRole: { IsActive: false } },
  },
  'AWS::Lightsail::Instance': { Hardware: { Disks: [] } },
  'AWS::MediaTailor::PlaybackConfiguration': { DashConfiguration: {}, HlsConfiguration: {} },
  'AWS::Route53::HostedZone': { HostedZoneFeatures: {} },
  'AWS::S3Files::FileSystem': {
    SynchronizationConfiguration: {
      ExpirationDataRules: [{ DaysAfterLastAccess: 30 }],
      ImportDataRules: [{ Prefix: '', SizeLessThan: 131072, Trigger: 'ON_DIRECTORY_FIRST_ACCESS' }],
    },
  },
};

export function removedObjectEntries(
  resourceType: string | undefined
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  // Own keys only: a template Type such as `constructor` must not read the prototype.
  return resourceType !== undefined && Object.hasOwn(REMOVED_OBJECT_CARRY, resourceType)
    ? REMOVED_OBJECT_CARRY[resourceType]!
    : {};
}

export function withMeasuredRemovedObjects(
  patch: readonly JsonPatchOp[],
  previous: Record<string, unknown>,
  resourceType: string,
  context?: RecordedValues
): JsonPatchOp[] {
  const entries = Object.entries(removedObjectEntries(resourceType));
  return patch.map((op) => {
    if (op.op === 'remove') {
      const entry = entries.find(([object]) => !object.includes('.') && op.path === `/${object}`);
      return entry === undefined
        ? markRemovedHolder(op, previous, resourceType, context)
        : { op: 'replace', path: op.path, value: structuredClone(entry[1]) };
    }
    if (entries.length === 0) return op;
    const key = topLevelKeyOf(op);
    if (key === undefined || !isPlainObject(op.value)) return op;
    let value: Record<string, unknown> | undefined;
    for (const [dotted, defaults] of entries) {
      const object = dotted.split('.');
      if (object.length < 2 || object[0] !== key) continue;
      if (valueAt(previous, object) === undefined) continue;
      if (firstAbsentIndex(value ?? op.value, object.slice(1)) === -1) continue;
      value ??= structuredClone(op.value);
      let parent = value;
      for (const segment of object.slice(1, -1)) {
        if (!isPlainObject(parent[segment])) parent[segment] = {};
        parent = parent[segment] as Record<string, unknown>;
      }
      parent[object[object.length - 1]!] = structuredClone(defaults);
    }
    return value === undefined ? op : markCarriedFromLive({ ...op, value }, carriedLivePaths(op));
  });
}

/**
 * Absent from both op and previous: carry the whole object. Removed by the template (present in
 * previous): list nothing.
 */
export function nestedReadOnlyGaps(
  patch: readonly JsonPatchOp[],
  readOnlyPaths: ReadonlyArray<readonly string[]>,
  previous?: Record<string, unknown>
): string[][] {
  const gaps: string[][] = [];
  const listed = new Set<string>();
  const list = (gap: string[]): void => {
    const id = JSON.stringify(gap);
    if (listed.has(id)) return;
    listed.add(id);
    gaps.push(gap);
  };
  for (const op of patch) {
    const key = topLevelKeyOf(op);
    if (key === undefined || !isPlainObject(op.value)) continue;
    for (const path of readOnlyPaths) {
      if (path.length < 2 || path[0] !== key) continue;
      const absent = firstAbsentIndex(op.value, path.slice(1));
      if (absent === -1) continue;
      if (absent === path.length - 2) {
        list([...path]);
        continue;
      }
      if (previous === undefined) continue;
      const object = path.slice(0, absent + 2);
      if (valueAt(previous, object) === undefined) list(object);
    }
  }
  return gaps;
}

const CARRIED = new WeakMap<object, ReadonlyArray<readonly string[]>>();

/** Keyed by the op object: a copy of the op carries no marks. */
export function carriedLivePaths(op: object): ReadonlyArray<readonly string[]> {
  return CARRIED.get(op) ?? [];
}

/** Every helper that puts live content into a patch op must mark it here. */
export function markCarriedFromLive<T extends object>(
  op: T,
  paths: ReadonlyArray<readonly string[]>
): T {
  if (paths.length > 0) CARRIED.set(op, [...carriedLivePaths(op), ...paths]);
  return op;
}

export function withCarriedCreateOnlyMembers(
  patch: readonly JsonPatchOp[],
  gaps: ReadonlyArray<readonly string[]>,
  liveModel: Record<string, unknown>
): JsonPatchOp[] {
  return patch.map((op) => {
    const holder = REMOVED_HOLDERS.get(op);
    if (holder !== undefined) return withLiveCreateOnlyKept(op, holder, gaps, liveModel);
    const key = topLevelKeyOf(op);
    if (key === undefined || !isPlainObject(op.value)) return op;
    let value: Record<string, unknown> | undefined;
    const carried: string[][] = [];
    for (const path of gaps) {
      if (path[0] !== key) continue;
      const live = valueAt(liveModel, path);
      if (live === undefined) continue;
      carried.push([...path]);
      value ??= structuredClone(op.value);
      const rest = path.slice(1);
      let parent = value;
      for (const segment of rest.slice(0, -1)) {
        if (!isPlainObject(parent[segment])) parent[segment] = {};
        parent = parent[segment] as Record<string, unknown>;
      }
      parent[rest[rest.length - 1]!] = live;
    }
    return value === undefined
      ? op
      : markCarriedFromLive({ ...op, value }, [...carriedLivePaths(op), ...carried]);
  });
}

/** A holder whose create-only members AWS does not hold stays a plain removal. */
function withLiveCreateOnlyKept(
  op: JsonPatchOp,
  holder: readonly string[],
  gaps: ReadonlyArray<readonly string[]>,
  liveModel: Record<string, unknown>
): JsonPatchOp {
  const value: Record<string, unknown> = {};
  const carried: string[][] = [];
  for (const path of gaps) {
    if (!isUnder(path, holder)) continue;
    const live = valueAt(liveModel, path);
    if (live === undefined) continue;
    let parent = value;
    for (const segment of path.slice(holder.length, -1)) {
      if (!isPlainObject(parent[segment])) parent[segment] = {};
      parent = parent[segment] as Record<string, unknown>;
    }
    parent[path[path.length - 1]!] = live;
    carried.push([...path]);
  }
  if (carried.length === 0) return op;
  return markCarriedFromLive({ op: 'replace', path: op.path, value }, carried);
}
