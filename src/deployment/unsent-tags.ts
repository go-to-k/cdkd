/**
 * Most services take the changed tags of a write alone, so its read can show a change made outside
 * cdkd at every other tag. `unsent-baseline.ts` decides whole properties; this decides each tag of
 * one the write changed.
 */
import { isServiceManagedTagKey, isTagListKey } from '../cli/commands/drift/revert-merge.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { keyOrderFreeJson } from './deploy-value-equality.js';
import { isIntrinsic, setOwn, tagMap } from './expected-baseline.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from './secret-redaction/recorded-secrecy.js';

type Bag = Record<string, unknown>;
/** A list entry, or the value of a map member. */
type Tag = { entry: Bag } | { value: unknown };

const valueOf = (tag: Tag): unknown => ('entry' in tag ? tag.entry['Value'] : tag.value);
/** A template may spell a tag's value as a number, and a service leaves out an empty one. */
const plain = (value: unknown): string =>
  typeof value === 'object' && value !== null ? keyOrderFreeJson(value)! : String(value ?? '');
const isSecret = (tag: Tag | undefined): boolean =>
  tag !== undefined && (mentionsMask(valueOf(tag)) || valueMentionsDynamicReference(valueOf(tag)));

function tagsOf(bag: Readonly<Bag> | undefined, key: string): Map<string, Tag> | undefined {
  const value = bag !== undefined && hasOwnKey(bag, key) ? bag[key] : undefined;
  if (isIntrinsic(value) || tagMap(value) === undefined) return undefined;
  if (Array.isArray(value)) {
    return new Map((value as Bag[]).map((entry) => [entry['Key'] as string, { entry }]));
  }
  return new Map(
    Object.entries((value ?? {}) as Bag).map(([name, held]) => [name, { value: held }])
  );
}

/** `whole`: both are what AWS answered. A template leaves out what a service fills in. */
function sameTag(a: Tag | undefined, b: Tag | undefined, whole: boolean): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (plain(valueOf(a)) !== plain(valueOf(b))) return false;
  if (!('entry' in a) || !('entry' in b)) return true;
  const [one, other] = [a.entry, b.entry];
  return Object.keys({ ...one, ...other }).every(
    (member) =>
      (!whole && !(hasOwnKey(one, member) && hasOwnKey(other, member))) ||
      plain(one[member]) === plain(other[member])
  );
}

export interface UnsentTagsArgs {
  /** The tag property. */
  key: string;
  read: Readonly<Bag>;
  /** The properties the writes started from, one bag per write. */
  before: readonly Readonly<Bag>[];
  after: Readonly<Bag> | undefined;
  /** The earlier baseline. Without one, only the template says what AWS should hold. */
  earlier: Readonly<Bag> | undefined;
}

/** The tag properties of a write that changed some of their tags. */
export function changedTagKeys(
  before: readonly Readonly<Bag>[],
  after: Readonly<Bag> | undefined
): string[] {
  const keys = new Set([...before, after ?? {}].flatMap((bag) => Object.keys(bag)));
  return [...keys].filter(
    (key) =>
      isTagListKey(key) &&
      before.some((bag) => keyOrderFreeJson(bag[key]) !== keyOrderFreeJson(after?.[key]))
  );
}

/**
 * `baseline` with each tag of `key` no write sent as AWS holds it where that is the template's or the
 * earlier value, else as the earlier baseline has it.
 */
export function withUnsentTags(baseline: Bag, args: UnsentTagsArgs): Bag {
  const { key, read, earlier } = args;
  const [declared, live, was] = [args.after, read, earlier].map((bag) => tagsOf(bag, key));
  const starts = args.before.map((bag) => tagsOf(bag, key));
  if (!declared || !live || !was || starts.includes(undefined)) return baseline;
  const isSent = (name: string): boolean =>
    starts.some((bag) => keyOrderFreeJson(bag!.get(name)) !== keyOrderFreeJson(declared.get(name)));
  // An answer without any tag that lacks one just sent does not show tags at all.
  if (!hasOwnKey(read, key) && [...declared.keys()].some(isSent)) return baseline;
  const wanted = new Map<string, Tag | undefined>();
  for (const name of new Set([...declared.keys(), ...live.keys(), ...was.keys()])) {
    if (isSent(name) || isServiceManagedTagKey(name)) continue;
    const [own, now, then] = [declared.get(name), live.get(name), was.get(name)];
    // A masked or unresolved value could never equal what AWS holds.
    if (isSecret(own) || isSecret(then)) continue;
    if (own !== undefined) {
      const isFine =
        (now !== undefined && sameTag(own, now, false)) ||
        (earlier !== undefined && sameTag(now, then, true));
      wanted.set(name, isFine ? now : earlier === undefined ? own : then);
    } else if (earlier !== undefined && now !== undefined) {
      // One AWS lacks can be gone because the write replaced every tag.
      wanted.set(name, sameTag(now, then, true) ? now : then);
    }
  }
  return withTags(baseline, key, wanted, [read[key], earlier?.[key], args.after?.[key]]);
}

/** `spelled`: the first that holds anything says whether tags are a list or a map. */
function withTags(
  bag: Bag,
  key: string,
  wanted: ReadonlyMap<string, Tag | undefined>,
  spelled: readonly unknown[]
): Bag {
  const held = tagsOf(bag, key);
  if (held === undefined) return bag;
  let changed = false;
  for (const [name, tag] of wanted) {
    if (sameTag(held.get(name), tag, true)) continue;
    changed = true;
    if (tag === undefined) held.delete(name);
    else held.set(name, tag);
  }
  if (!changed) return bag;
  const out = { ...bag };
  if (Array.isArray(spelled.find((value) => value !== undefined && value !== null))) {
    const list = [...held].map(([Key, tag]) =>
      'entry' in tag ? structuredClone(tag.entry) : { Key, Value: tag.value }
    );
    setOwn(out, key, list);
  } else {
    const map: Bag = {};
    for (const [name, tag] of held) setOwn(map, name, valueOf(tag));
    setOwn(out, key, map);
  }
  return out;
}

/** `older` with the tags of `key` no write sent as `newer`, a later baseline of the resource, has them. */
export function withNewerUnsentTags(
  older: Readonly<Bag>,
  newer: Readonly<Bag>,
  { key, before, after }: Pick<UnsentTagsArgs, 'key' | 'before' | 'after'>
): Bag {
  const declared = tagsOf(after, key);
  const starts = before.map((bag) => tagsOf(bag, key));
  const [now, then] = [tagsOf(newer, key), tagsOf(older, key)];
  if (!declared || !now || !then || starts.includes(undefined)) return { ...older };
  const wanted = new Map<string, Tag | undefined>();
  for (const name of new Set([...now.keys(), ...then.keys()])) {
    const isSent = starts.some(
      (bag) => keyOrderFreeJson(bag!.get(name)) !== keyOrderFreeJson(declared.get(name))
    );
    if (!isSent && !isSecret(now.get(name)) && !isSecret(then.get(name))) {
      wanted.set(name, now.get(name));
    }
  }
  return withTags({ ...older }, key, wanted, [older[key], newer[key]]);
}
