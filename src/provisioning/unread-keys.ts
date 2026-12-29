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
  const isNoted = (entry: unknown): entry is Bag =>
    typeof entry === 'object' && entry !== null && (entry as Bag)[note.member] === note.value;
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
  const isNoted = (entry: unknown): boolean =>
    typeof entry === 'object' && entry !== null && (entry as Bag)[note.member] === note.value;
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
export function withFailedTagCaptureUnread(record: ResourceState, aws: Bag): ResourceState {
  const observed = record.observedProperties;
  if (observed === undefined || !TAGS_ONCE_RECORDED_EMPTY.has(record.resourceType)) return record;
  const captured = hasOwnKey(observed, 'Tags') ? observed['Tags'] : undefined;
  if (!Array.isArray(captured) || captured.length > 0) return record;
  const holdsTags = (value: unknown): boolean =>
    typeof value === 'object' && value !== null && Object.keys(value).length > 0;
  if (!holdsTags(record.properties?.['Tags']) || !holdsTags(aws['Tags'])) return record;
  const rest = { ...observed };
  delete rest['Tags'];
  return {
    ...record,
    observedProperties: rest,
    unreadKeysAtCapture: [...unreadAtCaptureOf(record), 'Tags'],
  };
}
