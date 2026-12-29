/**
 * Keys one failed call left out of a read that otherwise answered. A read that swallows a failure
 * must report it here, or an unread key is taken for an unset one.
 */
import type { ReadCurrentStateContext } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { isPermissionDenial } from './identity-read-denied.js';
import { hasOwnKey } from '../utils/own-keys.js';

type Bag = Record<string, unknown>;

export function noteUnreadKeys(
  context: Pick<ReadCurrentStateContext, 'unreadKeys'> | undefined,
  keys: readonly string[]
): void {
  for (const key of keys) context?.unreadKeys?.add(key);
}

/** Not asked for, because the record keeps as a secret what the read needs: no re-run clears it. */
export function noteSecretKeys(
  context: Pick<ReadCurrentStateContext, 'secretKeys'> | undefined,
  keys: readonly string[]
): void {
  for (const key of keys) context?.secretKeys?.add(key);
}

/** One element of a list key: `<key>[<member>=<value>]`. The rest of the list is still compared. */
export function noteUnreadElement(
  context: Pick<ReadCurrentStateContext, 'unreadKeys'> | undefined,
  key: string,
  member: string,
  value: string
): void {
  noteUnreadKeys(context, [`${key}[${member}=${value}]`]);
}

/**
 * A declared `path` in the item `of` (`<member>=<value>`) of a list, which the provider compares with
 * the template where the baseline lacks it: a capture that could not read it leaves no mark.
 */
export function noteUnreadDeclaredMember(
  context: Pick<ReadCurrentStateContext, 'unreadKeys'> | undefined,
  key: string,
  path: string,
  of: string
): void {
  noteUnreadKeys(context, [`${key} (declared ${path}, ${of})`]);
}

interface DeclaredMemberNote extends ElementNote {
  path: string[];
}

function declaredMemberNoteOf(name: string): DeclaredMemberNote | undefined {
  const [, key, path, member, value] = /^(\S+) \(declared (\S+), ([^=]+)=(.*)\)$/s.exec(name) ?? [];
  return key === undefined
    ? undefined
    : { key, path: path!.split('.'), member: member!, value: value! };
}

/** `list` with the member as `before` holds it, where it holds one. */
function withDeclaredMemberFrom(list: unknown, before: unknown, note: DeclaredMemberNote): unknown {
  const isNoted = (entry: unknown): entry is Bag => isNotedEntry(entry, note);
  const from: unknown = Array.isArray(before) ? before.find(isNoted) : undefined;
  if (!Array.isArray(list) || from === undefined) return list;
  const put = (to: unknown, held: unknown, [name, ...rest]: readonly string[]): unknown => {
    if (name === undefined) return structuredClone(held);
    if (typeof held !== 'object' || held === null || !hasOwnKey(held as Bag, name)) return to;
    const own = (to ?? {}) as Bag;
    const next = put(own[name], (held as Bag)[name], rest);
    return next === undefined ? to : { ...own, [name]: next };
  };
  return list.map((entry: unknown) => (isNoted(entry) ? put(entry, from, note.path) : entry));
}

interface ElementNote {
  key: string;
  member: string;
  value: string;
}

const isNotedEntry = (entry: unknown, { member, value }: ElementNote): entry is Bag =>
  typeof entry === 'object' && entry !== null && (entry as Bag)[member] === value;

function elementNoteOf(name: string): ElementNote | undefined {
  const [, key, member, value] = /^([^[\]]+)\[([^=\]]+)=(.*)\]$/s.exec(name) ?? [];
  return key === undefined ? undefined : { key, member: member!, value: value! };
}

/** For display: an id can be a value the template keeps secret, so it is left out. */
export function unreadKeyLabel(name: string): string {
  const note = elementNoteOf(name);
  return note?.member === 'Id' ? `${note.key} (an entry the record does not hold)` : name;
}

/** The element takes the baseline's value. One AWS lacks stays gone, one the baseline lacks is left out. */
function withElementFromBaseline(live: unknown, baseline: unknown, note: ElementNote): unknown {
  if (!Array.isArray(live)) return live;
  const isNoted = (entry: unknown): boolean => isNotedEntry(entry, note);
  const recorded = structuredClone((Array.isArray(baseline) ? baseline : []).filter(isNoted));
  const out: unknown[] = [];
  for (const entry of live as unknown[]) {
    if (!isNoted(entry)) out.push(entry);
    else if (recorded.length > 0) out.push(recorded.shift());
  }
  return out;
}

/** The error class and the permission to allow; never AWS's text, which can quote a value. */
export function unreadCause(err: unknown, action: string): string {
  const name = (err as { name?: unknown } | null)?.name;
  const errorClass =
    typeof name === 'string' && /^[A-Za-z0-9]{1,64}$/.test(name) ? name : 'an error';
  return `${errorClass}${isPermissionDenial(err) ? `; allow ${action}` : ''}`;
}

/** Each unread key takes the baseline's value, so neither a comparison nor a revert moves it. */
export function withUnreadFromBaseline(aws: Bag, baseline: Bag, unread: ReadonlySet<string>): Bag {
  if (unread.size === 0) return aws;
  const out = { ...aws };
  for (const key of unread) {
    const note = elementNoteOf(key);
    if (note !== undefined) {
      if (hasOwnKey(out, note.key))
        out[note.key] = withElementFromBaseline(out[note.key], baseline[note.key], note);
    } else if (hasOwnKey(baseline, key)) out[key] = structuredClone(baseline[key]);
    else delete out[key];
  }
  return out;
}

/** Keys the capture could not read and no later write of the baseline supplied. */
export function unreadAtCaptureOf(
  record: Pick<ResourceState, 'unreadKeysAtCapture' | 'observedProperties'>
): string[] {
  const { observedProperties: observed, unreadKeysAtCapture: keys } = record;
  if (observed === undefined || !Array.isArray(keys)) return [];
  return keys.filter((key) => typeof key === 'string' && !hasOwnKey(observed, key));
}

/** The list elements among them, which a later read cannot be compared with either. */
export function unreadElementsAtCaptureOf(
  record: Pick<ResourceState, 'unreadKeysAtCapture' | 'observedProperties'>
): string[] {
  return unreadAtCaptureOf(record).filter((name) => elementNoteOf(name) !== undefined);
}

/**
 * Call last, after the unset keys are stamped. `prior` is the record whose baseline the capture
 * replaces: its value still holds for a key whose sent value did not change.
 */
export function settleUnreadKeysAtCapture(
  record: ResourceState,
  unread: ReadonlySet<string>,
  prior?: Pick<ResourceState, 'properties' | 'observedProperties' | 'unreadKeysAtCapture'>
): void {
  const unreadBefore = prior?.unreadKeysAtCapture ?? [];
  delete record.unreadKeysAtCapture;
  if (unread.size === 0 || record.observedProperties === undefined) return;
  const observed = record.observedProperties;
  const left: string[] = [];
  const before = prior?.observedProperties;
  const stillHolds = (key: string): boolean =>
    before !== undefined &&
    hasOwnKey(before, key) &&
    JSON.stringify(prior?.properties?.[key]) === JSON.stringify(record.properties?.[key]);
  for (const key of [...unread].sort()) {
    const declared = declaredMemberNoteOf(key);
    if (declared !== undefined) {
      if (stillHolds(declared.key) && hasOwnKey(observed, declared.key))
        observed[declared.key] = withDeclaredMemberFrom(
          observed[declared.key],
          before![declared.key],
          declared
        );
      continue;
    }
    const note = elementNoteOf(key);
    if (note !== undefined) {
      if (stillHolds(note.key) && !unreadBefore.includes(key))
        observed[note.key] = withElementFromBaseline(observed[note.key], before![note.key], note);
      else left.push(key);
    } else if (stillHolds(key)) {
      observed[key] = structuredClone(before![key]);
    } else {
      delete observed[key];
      left.push(key);
    }
  }
  if (Array.isArray(record.ccUnsetKeysAtCapture)) {
    record.ccUnsetKeysAtCapture = record.ccUnsetKeysAtCapture.filter((key) => !unread.has(key));
  }
  if (left.length > 0) record.unreadKeysAtCapture = left;
}

/** The top-level key a note is about: `Key`, `Key[Member=value]` or `Key (detail)`. */
export function unreadKeyOf(name: string): string {
  return elementNoteOf(name)?.key ?? name.split(' (')[0]!;
}

/**
 * `bag`, a baseline of `record`, as far as it shows `key`: without the list entries a capture could not
 * read, and undefined where it could not read the key at all. Without `aws`, a live read, only the
 * notes the record holds count. `sides` are the templates on the other side of a write before that read.
 */
export function withoutUnreadAt(
  bag: Readonly<Bag> | undefined,
  record: ResourceState,
  key: string,
  aws?: Readonly<Bag>,
  sides: readonly (Readonly<Bag> | undefined)[] = []
): Readonly<Bag> | undefined {
  const known = aws === undefined ? record : withFailedTagCaptureUnread(record, aws, sides);
  const names = unreadAtCaptureOf(known).filter((name) => unreadKeyOf(name) === key);
  if (bag === undefined || names.length === 0) return bag;
  const list = bag[key];
  const notes = names.map(elementNoteOf);
  if (!Array.isArray(list) || notes.includes(undefined)) return undefined;
  const isRead = (entry: unknown): boolean => !notes.some((note) => isNotedEntry(entry, note!));
  return { ...bag, [key]: list.filter(isRead) };
}

/** After `keys` of the baseline took the value of a read that answered them whole. */
export function unlistReadKeys(record: ResourceState, keys: readonly string[]): void {
  const listed = record.unreadKeysAtCapture;
  if (!Array.isArray(listed)) return;
  const left = listed.filter((name) => !keys.includes(unreadKeyOf(name)));
  if (left.length === 0) delete record.unreadKeysAtCapture;
  else record.unreadKeysAtCapture = left;
}

const TAGS_ONCE_RECORDED_EMPTY: ReadonlySet<string> = new Set([
  'AWS::Glue::Connection',
  'AWS::Glue::Crawler',
  'AWS::Glue::Job',
  'AWS::Glue::Trigger',
  'AWS::Glue::Workflow',
]);

/**
 * A record without `unreadKeysAtCapture` may hold `Tags: []` for a failed tag read. Live tags beside
 * declared ones prove it unread; empty live tags may be an accepted removal, so they do not.
 */
export function withFailedTagCaptureUnread(
  record: ResourceState,
  aws: Bag,
  sides: readonly (Bag | undefined)[] = []
): ResourceState {
  const observed = record.observedProperties;
  if (record.resourceType === 'AWS::DynamoDB::GlobalTable') {
    return withFailedReplicaTagCaptureUnread(record, aws, sides);
  }
  if (observed === undefined || !isTagListNeverRead(observed, record, aws)) return record;
  const rest = { ...observed };
  delete rest['Tags'];
  return {
    ...record,
    observedProperties: rest,
    unreadKeysAtCapture: [...unreadAtCaptureOf(record), 'Tags'],
  };
}

function isTagListNeverRead(baseline: Bag, record: ResourceState, aws: Bag): boolean {
  if (!TAGS_ONCE_RECORDED_EMPTY.has(record.resourceType)) return false;
  const captured = hasOwnKey(baseline, 'Tags') ? baseline['Tags'] : undefined;
  if (!Array.isArray(captured) || captured.length > 0) return false;
  const holdsTags = (value: unknown): boolean =>
    typeof value === 'object' && value !== null && Object.keys(value).length > 0;
  return holdsTags(record.properties?.['Tags']) && holdsTags(aws['Tags']);
}

/** The same for the tags of a replica, whose note leaves out the whole replica. */
function withFailedReplicaTagCaptureUnread(
  record: ResourceState,
  aws: Bag,
  sides: readonly (Bag | undefined)[]
): ResourceState {
  const known = unreadAtCaptureOf(record);
  const unread = [...replicaTagsNeverRead(record.observedProperties, record, aws, sides).keys()]
    .map((region) => `Replicas[Region=${region}]`)
    .filter((note) => !known.includes(note));
  return unread.length === 0 ? record : { ...record, unreadKeysAtCapture: [...known, ...unread] };
}

/**
 * The declared tags of each replica whose recorded list is empty although AWS holds a tag with a declared
 * key, by Region. Without such a key the empty list stands: it can be an accepted removal of them all.
 * A tag that differs in `sides` shows nothing, since the write sent it.
 */
function replicaTagsNeverRead(
  baseline: Bag | undefined,
  record: ResourceState,
  aws: Bag,
  sides: readonly (Bag | undefined)[] = []
): Map<string, unknown[]> {
  const [observed, declared, live] = [baseline, record.properties, aws].map(tagsByReplica);
  const others = sides.map(tagsByReplica);
  return new Map(
    [...declared!].filter(([region, tags]) => {
      if (observed!.get(region)?.length !== 0) return false;
      const unsent = tags.filter((tag) =>
        others.every((side) => side.get(region)?.some((one) => jsonOf(one) === jsonOf(tag)))
      );
      const keys = new Set(unsent.map(tagKeyOf));
      return (live!.get(region) ?? []).some((tag) => keys.has(tagKeyOf(tag)));
    })
  );
}

const tagKeyOf = (tag: unknown): unknown => (tag as Bag | null)?.['Key'];
const jsonOf = (tag: unknown): string => {
  const { Key, Value } = (tag ?? {}) as Bag;
  return JSON.stringify([Key, Value]);
};

function replicasOf(bag: Bag | undefined): Bag[] {
  const replicas = bag?.['Replicas'];
  return (Array.isArray(replicas) ? (replicas as unknown[]) : []).filter(
    (replica): replica is Bag => typeof replica === 'object' && replica !== null
  );
}

function tagsByReplica(bag: Bag | undefined): Map<string, unknown[]> {
  const out = new Map<string, unknown[]>();
  for (const { Region: region, Tags: tags } of replicasOf(bag)) {
    if (typeof region === 'string' && Array.isArray(tags)) out.set(region, tags as unknown[]);
  }
  return out;
}

/** Holds a replica whose tags the baseline never read to its declared tags, for a new capture. */
export function putDeclaredTagsWhereNeverRead(record: ResourceState, aws: Bag): void {
  const { observedProperties, resourceType } = record;
  if (resourceType !== 'AWS::DynamoDB::GlobalTable' || observedProperties === undefined) return;
  record.observedProperties = withDeclaredTagsWhereNeverRead(observedProperties, record, aws);
}

/**
 * `baseline`, an earlier one of `record`, with the declared tags where it says "none" for a read that
 * failed: a later one merged into it then shows which of them were removed since.
 */
export function withDeclaredTagsWhereNeverRead(
  baseline: Bag,
  record: ResourceState,
  aws: Bag
): Bag {
  if (record.resourceType !== 'AWS::DynamoDB::GlobalTable') {
    return isTagListNeverRead(baseline, record, aws)
      ? { ...baseline, Tags: structuredClone(record.properties['Tags']) }
      : baseline;
  }
  const tags = replicaTagsNeverRead(baseline, record, aws);
  if (tags.size === 0) return baseline;
  const Replicas = replicasOf(baseline).map((replica) => {
    const declared = tags.get(replica['Region'] as string);
    return declared === undefined ? replica : { ...replica, Tags: structuredClone(declared) };
  });
  return { ...baseline, Replicas };
}
