/** Stores property names only, never values, so no secret can reach this field. */
import {
  mentionsDynamicReference,
  mentionsMask,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import type { ResourceState } from '../types/state.js';

export function unsettledPropertiesOf(record: unknown): ReadonlySet<string> {
  if (record === null || typeof record !== 'object') return new Set();
  const value = (record as { unsettledProperties?: unknown }).unsettledProperties;
  if (!Array.isArray(value)) return new Set();
  return new Set(
    value.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
  );
}

export function withUnsettledProperties<R extends ResourceState>(
  record: R,
  names: Iterable<string>
): R {
  const merged = new Set(unsettledPropertiesOf(record));
  const before = merged.size;
  for (const name of names) {
    if (typeof name === 'string' && name !== '') merged.add(name);
  }
  if (merged.size === before && Array.isArray(record.unsettledProperties)) return record;
  if (merged.size === 0) return withoutUnsettledProperties(record);
  return {
    ...withoutStrayReplacedKeys(record),
    unsettledProperties: [...merged].sort(),
  };
}

/** An entry for a name no longer unsettled is stale (an older binary clears only the marks). */
function withoutStrayReplacedKeys<R extends ResourceState>(record: R): R {
  if (!Object.hasOwn(record, 'unsettledReplacedKeys')) return record;
  const kept = [...unsettledReplacedKeysOf(record)].sort();
  const { unsettledReplacedKeys: _stale, ...rest } = record;
  return (kept.length > 0 ? { ...rest, unsettledReplacedKeys: kept } : rest) as R;
}

export function withoutUnsettledProperties<R extends ResourceState>(record: R): R {
  if (
    !Object.hasOwn(record, 'unsettledProperties') &&
    !Object.hasOwn(record, 'unsettledItems') &&
    !Object.hasOwn(record, 'unsettledReplacedKeys')
  ) {
    return record;
  }
  const {
    unsettledProperties: _cleared,
    unsettledItems: _items,
    unsettledReplacedKeys: _replaced,
    ...rest
  } = record;
  return rest as R;
}

export function unsettledReplacedKeysOf(record: unknown): ReadonlySet<string> {
  if (record === null || typeof record !== 'object') return new Set();
  const value = (record as { unsettledReplacedKeys?: unknown }).unsettledReplacedKeys;
  if (!Array.isArray(value)) return new Set();
  const unsettled = unsettledPropertiesOf(record);
  return new Set(
    value.filter((entry): entry is string => typeof entry === 'string' && unsettled.has(entry))
  );
}

/** A rebuild that re-adds names by hand drops the field: carry `from`'s entries it still marks. */
export function withUnsettledReplacedKeysOf<R extends ResourceState>(
  record: R,
  from: ResourceState
): R {
  const unsettled = unsettledPropertiesOf(record);
  const keys = [...new Set([...unsettledReplacedKeysOf(record), ...unsettledReplacedKeysOf(from)])]
    .filter((name) => unsettled.has(name))
    .sort();
  if (keys.length === 0) return record;
  return { ...record, unsettledReplacedKeys: keys };
}

/**
 * The names of `left` whose recorded value is not the one the update sent: AWS may still apply the
 * sent value, which no field of the record holds.
 */
export function unsettledReplacedField(
  left: readonly string[],
  result: { wasReplaced?: boolean; leftUnsettled?: readonly string[] } | undefined,
  sent: Readonly<Record<string, unknown>>,
  recorded: Readonly<Record<string, unknown>>
): { unsettledReplacedKeys?: string[] } {
  const own = new Set(withLeftUnsettled([], result));
  const keys = left
    .filter(
      (name) => own.has(name) && keyOrderFreeJson(sent[name]) !== keyOrderFreeJson(recorded[name])
    )
    .sort();
  return keys.length > 0 ? { unsettledReplacedKeys: keys } : {};
}

function keyOrderFreeJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, node: unknown) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return node;
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(node).sort())
      sorted[key] = (node as Record<string, unknown>)[key];
    return sorted;
  });
}

export const UNSETTLED_ITEMS_PER_PATH_CAP = 100;
export const UNSETTLED_ITEM_LENGTH_CAP = 255;

/** A `<name>.dropped` entry: the update dropped members of the property the list does not name. */
export const DROPPED_WHOLE = '/';

/** A `<name>.dropped` entry: what AWS holds beside the template there is a failed update's. */
export const HOLDS_FAILED_VALUE = '/-';

export function unsettledItemsTopKey(path: string): string {
  const cut = path.search(/[.[]/);
  return cut === -1 ? path : path.slice(0, cut);
}

export function unsettledItemsOf(record: unknown): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, ReadonlySet<string>>();
  if (record === null || typeof record !== 'object') return out;
  const value = (record as { unsettledItems?: unknown }).unsettledItems;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out;
  const unsettled = unsettledPropertiesOf(record);
  for (const [path, entries] of Object.entries(value as Record<string, unknown>)) {
    if (!unsettled.has(unsettledItemsTopKey(path))) continue;
    if (!Array.isArray(entries) || entries.length > UNSETTLED_ITEMS_PER_PATH_CAP) continue;
    const names = entries.filter(
      (entry): entry is string =>
        typeof entry === 'string' && entry !== '' && entry.length <= UNSETTLED_ITEM_LENGTH_CAP
    );
    if (names.length > 0) out.set(path, new Set(names));
  }
  return out;
}

export function withoutItemPath<R extends ResourceState>(record: R, path: string): R {
  const items = (record as { unsettledItems?: unknown }).unsettledItems;
  if (items === null || typeof items !== 'object' || !Object.hasOwn(items, path)) return record;
  const rest = Object.fromEntries(Object.entries(items).filter(([key]) => key !== path));
  if (Object.keys(rest).length > 0) return { ...record, unsettledItems: rest };
  const { unsettledItems: _dropped, ...without } = record;
  return without as R;
}

export function isUsableAttemptedName(name: string): boolean {
  return !mentionsDynamicReference(name) && !mentionsMask(name);
}

export function withUnsettledItems<R extends ResourceState>(
  record: R,
  items: ReadonlyMap<string, Iterable<string>>
): R {
  const merged = new Map<string, Set<string>>();
  for (const [path, names] of unsettledItemsOf(record)) merged.set(path, new Set(names));
  const unsettled = unsettledPropertiesOf(record);
  let added = false;
  for (const [path, names] of items) {
    if (!unsettled.has(unsettledItemsTopKey(path))) continue;
    const set = merged.get(path) ?? new Set<string>();
    for (const name of names) {
      if (typeof name !== 'string' || name === '' || name.length > UNSETTLED_ITEM_LENGTH_CAP)
        continue;
      if (!set.has(name)) {
        set.add(name);
        added = true;
      }
    }
    if (set.size > 0) merged.set(path, set);
  }
  if (!added) return record;
  const field: Record<string, string[]> = {};
  for (const [path, set] of [...merged].sort(([a], [b]) => a.localeCompare(b))) {
    if (set.size <= UNSETTLED_ITEMS_PER_PATH_CAP) field[path] = [...set].sort();
    else if (path.endsWith('.dropped')) field[path] = [DROPPED_WHOLE];
  }
  return { ...record, unsettledItems: field };
}

export function unsettledItemsField(
  source: unknown,
  keys: Iterable<string>,
  added: ReadonlyMap<string, Iterable<string>> = new Map()
): { unsettledItems?: Record<string, string[]> } {
  const allowed = new Set(keys);
  const field: Record<string, string[]> = {};
  for (const [path, names] of unsettledItemsOf(source)) {
    if (allowed.has(unsettledItemsTopKey(path))) field[path] = [...names].sort();
  }
  const record = { unsettledProperties: [...allowed], unsettledItems: field } as ResourceState;
  const merged = withUnsettledItems(record, added).unsettledItems ?? {};
  return Object.keys(merged).length > 0 ? { unsettledItems: merged } : {};
}

export function stillUnsettledFields(
  source: Pick<ResourceState, 'awsReadRecordedKeys'> & object,
  keys: readonly string[],
  added?: ReadonlyMap<string, Iterable<string>>
): { unsettledItems?: Record<string, string[]>; awsReadRecordedKeys?: string[] } {
  const stamped = Array.isArray(source.awsReadRecordedKeys) ? source.awsReadRecordedKeys : [];
  const kept = stamped.filter((key) => keys.includes(key)).sort();
  return {
    ...unsettledItemsField(source, keys, added),
    ...(kept.length > 0 && { awsReadRecordedKeys: kept }),
  };
}

/** Every writer recording an `update()` result must pass names through here. */
export function withLeftUnsettled(
  names: readonly string[],
  result: { wasReplaced?: boolean; leftUnsettled?: readonly string[] } | undefined
): string[] {
  const left =
    result === undefined || result.wasReplaced === true || !Array.isArray(result.leftUnsettled)
      ? []
      : result.leftUnsettled.filter((name) => typeof name === 'string' && name !== '');
  return [...new Set([...names, ...left])].sort();
}

/** What only the provider's next `update()` can finish: no read of the resource shows it. */
const OWED_PATH = /^\w+\.(?:ScalableTargets\.|InlineCreated$)/;

export function owedItemsOf(record: unknown): ReadonlyMap<string, ReadonlySet<string>> {
  return new Map([...unsettledItemsOf(record)].filter(([path]) => OWED_PATH.test(path)));
}

type Items = ReadonlyMap<string, ReadonlySet<string>>;

/** For the delete of a recorded resource: the names go with the record. */
export function owedDeleteContext(record: unknown): { owedItems?: Items } {
  const owedItems = owedItemsOf(record);
  return owedItems.size > 0 ? { owedItems } : {};
}

/** The names of both, per path. */
export function joinedItems(...lists: readonly (Items | undefined)[]): Map<string, Set<string>> {
  const joined = new Map<string, Set<string>>();
  for (const [path, names] of lists.flatMap((items) => [...(items ?? [])])) {
    joined.set(path, new Set([...(joined.get(path) ?? []), ...names]));
  }
  return joined;
}

/** What a failed `update()` leaves for the next: the owed names it was given, and its own. */
export function owedAfterFailure(given: Items | undefined, left: Items): Map<string, Set<string>> {
  return joinedItems(new Map([...(given ?? [])].filter(([path]) => OWED_PATH.test(path))), left);
}

/**
 * Collects what a failing `update()` still owes, for the callers whose failure keeps no other mark:
 * a drift revert and a rollback. The last attempt speaks for each path.
 */
export function owedMarks(): {
  markAttempted: (path: string, items: readonly string[]) => void;
  keptOn: (record: ResourceState) => ResourceState;
} {
  const owed = new Map<string, ReadonlySet<string>>();
  return {
    markAttempted: (path, items) => {
      if (OWED_PATH.test(path)) owed.set(path, new Set(items));
    },
    keptOn: (record) =>
      owed.size === 0
        ? record
        : withUnsettledItems(
            withUnsettledProperties(record, [...owed.keys()].map(unsettledItemsTopKey)),
            owed
          ),
  };
}

/**
 * What this run's attempts added under a name its last one left unsettled: a retry finds it on AWS
 * and does not report it.
 */
export function ownMarksLeft(
  marks: Items | undefined,
  result: { wasReplaced?: boolean; leftUnsettled?: readonly string[] }
): Items {
  const left = new Set(withLeftUnsettled([], result));
  return new Map(
    [...(marks ?? [])].filter(
      ([path]) =>
        left.has(unsettledItemsTopKey(path)) &&
        !OWED_PATH.test(path) &&
        !path.endsWith(HELD_BEFORE_SUFFIX) &&
        path !== STICKINESS_SENT_PATH
    )
  );
}

/** `items` without the paths `result` reports; see {@link withoutReportedItems}. */
export function itemsNotReported(
  items: ReadonlyMap<string, ReadonlySet<string>>,
  result: Parameters<typeof leftUnsettledItemsOf>[0]
): ReadonlyMap<string, ReadonlySet<string>> {
  const reported = leftUnsettledItemsOf(result);
  return new Map([...items].filter(([path]) => !reported.has(path)));
}

/** `record` without the paths `result` reports: an update that tried a path says what is left. */
export function withoutReportedItems<R extends object>(
  record: R,
  result: Parameters<typeof leftUnsettledItemsOf>[0]
): R {
  const reported = leftUnsettledItemsOf(result);
  const items = (record as { unsettledItems?: Record<string, string[]> }).unsettledItems;
  if (reported.size === 0 || items === undefined) return record;
  return {
    ...record,
    unsettledItems: Object.fromEntries(
      Object.entries(items).filter(([path]) => !reported.has(path))
    ),
  };
}

/** The items of {@link withLeftUnsettled}'s names; every writer records both. */
export function leftUnsettledItemsOf(
  result:
    | { wasReplaced?: boolean; leftUnsettledItems?: Readonly<Record<string, readonly string[]>> }
    | undefined
): ReadonlyMap<string, readonly string[]> {
  if (result === undefined || result.wasReplaced === true) return new Map();
  return new Map(Object.entries(result.leftUnsettledItems ?? {}));
}

/** A path naming what AWS held before the latest failed update that left its key unsettled. */
export const HELD_BEFORE_SUFFIX = '.heldBefore';
export const STICKINESS_SENT_PATH = 'Policies.stickinessSent';

export function unsettledContextOf(...records: unknown[]): {
  unsettledProperties?: ReadonlySet<string>;
  unsettledItems?: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const names = new Set<string>();
  const items = new Map<string, Set<string>>();
  for (const record of records) {
    const newer = new Set(names);
    for (const name of unsettledPropertiesOf(record)) names.add(name);
    for (const [path, set] of unsettledItemsOf(record)) {
      // A newer record whose key is still unsettled read again; its silence means none held.
      const replaced = path.endsWith(HELD_BEFORE_SUFFIX) || path === STICKINESS_SENT_PATH;
      if (replaced && newer.has(unsettledItemsTopKey(path))) continue;
      const merged = items.get(path) ?? new Set<string>();
      for (const name of set) merged.add(name);
      items.set(path, merged);
    }
  }
  if (names.size === 0) return {};
  return { unsettledProperties: names, ...(items.size > 0 && { unsettledItems: items }) };
}

/**
 * Read before convergence replaces the previous side with AWS's. AWS-read keys are skipped: their
 * members are not template-declared.
 */
export function recordedUnsettledValues(
  properties: Readonly<Record<string, unknown>> | undefined,
  names: ReadonlySet<string> | undefined,
  awsReadKeys: unknown
): Readonly<Record<string, unknown>> | undefined {
  if (properties === undefined || names === undefined || names.size === 0) return undefined;
  const imported = new Set(Array.isArray(awsReadKeys) ? awsReadKeys : []);
  const out: Record<string, unknown> = {};
  for (const name of names) {
    if (imported.has(name) || !Object.hasOwn(properties, name)) continue;
    out[name] = properties[name];
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function withAwsReadRecordedKeys<R extends Pick<ResourceState, 'awsReadRecordedKeys'>>(
  record: R,
  keys: Iterable<string>
): R {
  const before = Array.isArray(record.awsReadRecordedKeys) ? record.awsReadRecordedKeys : [];
  const merged = [...new Set([...before, ...keys])].sort();
  if (merged.length === before.length) return record;
  return { ...record, awsReadRecordedKeys: merged };
}

export function forwardUnsettledField(
  attempted: Readonly<Record<string, unknown>> | undefined,
  record: unknown
): { forwardUnsettledValues?: Record<string, unknown> } {
  const values = forwardValuesOf(attempted, unsettledPropertiesOf(record));
  return values === undefined ? {} : { forwardUnsettledValues: values };
}

export function forwardUnsettledValuesFor(
  attempted: Readonly<Record<string, unknown>> | undefined,
  names: Iterable<string>
): { unsettledForwardValues?: Record<string, unknown> } {
  const values = forwardValuesOf(attempted, names);
  return values === undefined ? {} : { unsettledForwardValues: values };
}

function forwardValuesOf(
  attempted: Readonly<Record<string, unknown>> | undefined,
  names: Iterable<string>
): Record<string, unknown> | undefined {
  if (attempted === undefined) return undefined;
  const values: Record<string, unknown> = {};
  for (const name of names) if (Object.hasOwn(attempted, name)) values[name] = attempted[name];
  return Object.keys(values).length > 0 ? values : undefined;
}
