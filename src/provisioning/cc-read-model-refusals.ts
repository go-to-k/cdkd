import type { JsonPatchOp } from './json-patch-generator.js';
import {
  appliedModel,
  isPlainObject,
  isPrefix,
  parsePointer,
  schemaMemberGuard,
  schemaPathOverlaps,
  toPointer,
  valueAtIndexed,
  type Json,
} from './cc-patch-model.js';
import { nameSpelledIn } from './cc-named-member-retry.js';
import { isMaskedPlaceholderAt } from './cloud-control/read-masked-members.js';
import { immutablePathsBeyondSchema } from './cc-update-immutable-paths.js';
import { describeTypeWithThrottleRetry, hasNoRegistrySchema } from './describe-type.js';

export interface ReadModelSchema {
  /** False for a required member and for one at, above or below a create-only or read-only path. */
  readonly removable: (tokens: readonly string[]) => boolean;
  /** True at, above or below a create-only or read-only path; it says nothing about `required`. */
  readonly fixed: (tokens: readonly string[]) => boolean;
  /** False for an object whose schema has no members of its own: there `{}` is a value. */
  readonly hasMembers: (tokens: readonly string[]) => boolean;
  readonly tagKey: string | undefined;
}

/** Every schema node `at` can resolve to: a union's members sit in its branches. */
function schemaNodesAt(root: Json, at: readonly string[]): Json[] {
  const definitions = isPlainObject(root['definitions']) ? root['definitions'] : {};
  const expand = (node: unknown, hops = 0): Json[] => {
    if (!isPlainObject(node) || hops > 32) return [];
    const ref = node['$ref'];
    if (typeof ref === 'string') {
      const name = ref.startsWith('#/definitions/') ? ref.slice('#/definitions/'.length) : '';
      return expand(definitions[name], hops + 1);
    }
    const branches = ['oneOf', 'anyOf', 'allOf'].flatMap((key) =>
      Array.isArray(node[key]) ? (node[key] as unknown[]) : []
    );
    return [node, ...branches.flatMap((branch) => expand(branch, hops + 1))];
  };
  let nodes = expand(root);
  for (const token of at) {
    nodes = nodes.flatMap((node) => {
      const properties = node['properties'];
      if (isPlainObject(properties) && Object.hasOwn(properties, token)) {
        return expand(properties[token]);
      }
      return /^\d+$/.test(token) ? expand(node['items']) : [];
    });
  }
  return nodes;
}

export function readModelSchemaOf(resourceType: string, schema: unknown): ReadModelSchema {
  const root = isPlainObject(schema) ? schema : {};
  const tagging = isPlainObject(root['tagging']) ? root['tagging'] : {};
  const pointer = tagging['tagProperty'];
  const tokens = typeof pointer === 'string' ? parsePointer(pointer) : undefined;
  const properties = isPlainObject(root['properties']) ? root['properties'] : {};
  const named = tokens?.length === 2 && tokens[0] === 'properties' ? tokens[1] : undefined;
  const immutable = immutablePathsBeyondSchema(resourceType);
  const guarded = ['createOnlyProperties', 'readOnlyProperties']
    .flatMap((key) => (Array.isArray(root[key]) ? (root[key] as unknown[]) : []))
    .filter((p): p is string => typeof p === 'string' && p.startsWith('/properties/'))
    .map((p) => parsePointer(p.slice('/properties'.length))!)
    .concat(immutable.map((path) => [...path]));
  return {
    removable: schemaMemberGuard(schema, immutable),
    hasMembers: (at) =>
      schemaNodesAt(root, at).some(
        ({ properties }) => isPlainObject(properties) && Object.keys(properties).length > 0
      ),
    fixed: (at) => guarded.some((path) => schemaPathOverlaps(path, at)),
    tagKey: named ?? (Object.hasOwn(properties, 'Tags') ? 'Tags' : undefined),
  };
}

const schemas = new Map<string, Promise<ReadModelSchema | undefined>>();

export function clearReadModelSchemaCache(): void {
  schemas.clear();
}

export function readModelSchema(resourceType: string): Promise<ReadModelSchema | undefined> {
  if (hasNoRegistrySchema(resourceType)) return Promise.resolve(undefined);
  const cached = schemas.get(resourceType);
  if (cached !== undefined) return cached;
  const lookup = Promise.resolve()
    .then(() => describeTypeWithThrottleRetry(resourceType))
    .then((response) =>
      typeof response?.Schema === 'string'
        ? readModelSchemaOf(resourceType, JSON.parse(response.Schema))
        : undefined
    )
    .catch(() => undefined);
  schemas.set(resourceType, lookup);
  // Cache only a schema that was read; a failed lookup is retried.
  void lookup.then((found) => {
    if (found === undefined) schemas.delete(resourceType);
  });
  return lookup;
}

const VIOLATION = /(?:^|[(\s])#((?:\/[A-Za-z_][A-Za-z0-9_]*)+): ([^\n]+)/g;
const MISSING_MEMBER = /^required key \[[A-Za-z0-9_]+\] not found/;
const EMPTY_VALUE =
  /^(?:expected minimum item count: [1-9]\d*, found: 0|expected minLength: [1-9]\d*, actual: 0|expected minimum property count: [1-9]\d*, found: 0|failed validation constraint for keyword \[pattern\])/;

/**
 * Paths of the members a model validation refuses as an incomplete object, once each, plus the
 * empty values when it lists several violations: a lone empty value has its own retry.
 */
export function unsetMembersNamedIn(text: string): string[][] {
  const violations = [...text.matchAll(VIOLATION)];
  const pointers = violations
    .filter(
      ([, , reason]) =>
        MISSING_MEMBER.test(reason!) || (violations.length > 1 && EMPTY_VALUE.test(reason!))
    )
    .map((m) => m[1]!);
  return [...new Set(pointers)].map((p) => parsePointer(p)!);
}

function isUnset(value: unknown): boolean {
  if (value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  return isPlainObject(value) && Object.keys(value).length === 0;
}

/**
 * The read model spells an unset member `{}`, `[]` or `""`, which its own schema refuses. Only an
 * undeclared one is left out, so nothing a template sets is lost.
 */
export function undeclaredUnsetRemovals(
  members: ReadonlyArray<readonly string[]>,
  patch: readonly JsonPatchOp[],
  desired: Readonly<Json>,
  live: Json | undefined,
  fixed: ReadModelSchema['fixed']
): JsonPatchOp[] {
  if (live === undefined) return [];
  const sent = appliedModel(live, patch);
  if (sent === undefined) return [];
  const opPaths = patch.map((op) => parsePointer(op.path)!);
  const gone = new Map(
    members
      .filter(
        (at) =>
          isUnset(valueAtIndexed(sent, at)) &&
          valueAtIndexed(desired, at) === undefined &&
          !opPaths.some((op) => isPrefix(op, at) || isPrefix(at, op)) &&
          !fixed(at)
      )
      .map((at) => [toPointer(at), at])
  );
  // A holder left with no member would go out as `{}`, itself a value to some services.
  for (const [path, at] of gone) {
    const parent = at.slice(0, -1);
    const holder = valueAtIndexed(sent, parent);
    if (parent.length === 0 || !isPlainObject(holder) || fixed(parent)) continue;
    if (valueAtIndexed(desired, parent) !== undefined) continue;
    const children = Object.keys(holder).map((key) => toPointer([...parent, key]));
    if (!children.includes(path) || !children.every((child) => gone.has(child))) continue;
    if (opPaths.some((op) => isPrefix(parent, op))) continue;
    children.forEach((child) => gone.delete(child));
    gone.set(toPointer(parent), parent);
  }
  return [...gone.keys()].map((path) => ({ op: 'remove', path }));
}

/**
 * A whole-object write drops the members AWS filled in, and a handler comparing it with the read
 * model can refuse that as a removal. Returns what puts all of them back once a refusal names one;
 * a member either template declares is never among them.
 */
export function droppedMembersNamedIn(
  resourceType: string,
  refusals: readonly string[],
  patch: readonly JsonPatchOp[],
  desired: Readonly<Json>,
  previous: Readonly<Json>,
  live: Json | undefined
): JsonPatchOp[] {
  if (live === undefined || refusals.length === 0) return [];
  const sent = appliedModel(live, patch);
  if (sent === undefined) return [];
  return writtenObjectKeys(patch).flatMap((key) => {
    const [held, written] = [live[key], sent[key]];
    if (!isPlainObject(held) || !isPlainObject(written)) return [];
    const dropped = Object.keys(held).filter(
      (name) =>
        !Object.hasOwn(written, name) &&
        !isMaskedPlaceholderAt(resourceType, [key, name], held[name]) &&
        [desired, previous].every((bag) => valueAtIndexed(bag, [key, name]) === undefined)
    );
    if (!dropped.some((name) => refusals.some((text) => nameSpelledIn(name, text)))) return [];
    return dropped.map((name) => ({
      op: 'add' as const,
      path: toPointer([key, name]),
      value: structuredClone(held[name]),
    }));
  });
}

export function writtenObjectKeys(patch: readonly JsonPatchOp[]): string[] {
  return patch.flatMap((op) => {
    const at = parsePointer(op.path);
    return op.op !== 'remove' && at?.length === 1 && isPlainObject(op.value) ? [at[0]!] : [];
  });
}

/** Cloud Control's answer to a patch whose tag change drops an `aws:` tag the resource holds. */
const SYSTEM_TAG_REFUSAL = /aws: prefixed tag key names are not allowed for external use/;

export function isSystemTagRefusal(text: string): boolean {
  return SYSTEM_TAG_REFUSAL.test(text);
}

const isSystemKey = (key: unknown): key is string =>
  typeof key === 'string' && key.startsWith('aws:');

function entryKey(entry: unknown): unknown {
  return isPlainObject(entry) ? (entry['Key'] ?? entry['key'] ?? entry['TagKey']) : undefined;
}

function withSystemEntries(written: unknown, live: unknown): unknown {
  if (Array.isArray(live)) {
    if (written !== undefined && written !== null && !Array.isArray(written)) return undefined;
    const own = (written ?? []) as unknown[];
    const held = new Set(own.map(entryKey));
    const carried = live.filter((e) => isSystemKey(entryKey(e)) && !held.has(entryKey(e)));
    return carried.length === 0 ? undefined : [...own, ...carried];
  }
  if (!isPlainObject(live)) return undefined;
  if (written !== undefined && written !== null && !isPlainObject(written)) return undefined;
  const own = isPlainObject(written) ? written : {};
  const carried = Object.entries(live).filter(
    ([key]) => isSystemKey(key) && !Object.hasOwn(own, key)
  );
  return carried.length === 0 ? undefined : { ...own, ...Object.fromEntries(carried) };
}

/** Returns undefined when the patch drops no `aws:` tag the live model holds. */
export function withSystemTagsCarried(
  patch: readonly JsonPatchOp[],
  live: Json | undefined,
  tagKey: string | undefined
): JsonPatchOp[] | undefined {
  if (live === undefined || tagKey === undefined || !Object.hasOwn(live, tagKey)) return undefined;
  const onTags = (op: JsonPatchOp): boolean => parsePointer(op.path)?.[0] === tagKey;
  if (!patch.some(onTags)) return undefined;
  const sent = appliedModel(live, patch);
  if (sent === undefined) return undefined;
  const value = withSystemEntries(sent[tagKey], live[tagKey]);
  if (value === undefined) return undefined;
  return [
    ...patch.filter((op) => !onTags(op)),
    { op: 'add', path: toPointer([tagKey]), value: structuredClone(value) },
  ];
}
