/**
 * Most services take the changed tags of a write alone, so its read can show a change made outside
 * cdkd at every other tag. `unsent-baseline.ts` decides whole properties; this decides each tag of
 * one the write changed.
 */
import { isServiceManagedTagKey, isTagListKey } from '../cli/commands/drift/revert-merge.js';
import { OWN_TAGS, tagsRemovedIn, type TagSend } from '../provisioning/tag-sends.js';
import {
  unreadAtCaptureOf,
  unreadKeyOf,
  withFailedTagCaptureUnread,
} from '../provisioning/unread-keys.js';
import type { ResourceState } from '../types/state.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { keyOrderFreeJson } from './deploy-value-equality.js';
import { isIntrinsic, setOwn, tagMap } from './expected-baseline.js';
import {
  holdsNestedTags,
  mapNestedTagHolders,
  nestedTagHolders,
  showsNestedTags,
} from './nested-tags.js';
import { SECRET_MASK } from './secret-redaction/pairs.js';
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
  const names = isIntrinsic(value) ? undefined : tagMap(value);
  // A masked name says nothing about which tags are there.
  if (names === undefined || [...names.keys()].some((name) => mentionsMask(name))) return undefined;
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
  resourceType: string;
  /** The tag property, or one that holds nested tags. */
  key: string;
  read: Readonly<Bag>;
  /** The properties the writes started from, one bag per write. */
  before: readonly Readonly<Bag>[];
  after: Readonly<Bag> | undefined;
  /** The earlier baseline. Without one, only the template says what AWS should hold. */
  earlier: Readonly<Bag> | undefined;
  /** The tag plans of the last write, where its provider makes any. */
  sends?: readonly TagSend[] | undefined;
}

type OneListArgs = Omit<UnsentTagsArgs, 'resourceType'> & {
  /** Whose tags they are, as a plan names it. */
  holder: string;
};

/** Whether the write sent this tag. Tag plans compare values as text too. */
const isSentFrom = (
  starts: readonly (ReadonlyMap<string, Tag> | undefined)[],
  declared: ReadonlyMap<string, Tag>,
  name: string
): boolean => starts.some((bag) => !sameTag(bag!.get(name), declared.get(name), true));

/** Whether the baseline of `record` shows the tags at `key`: a capture may have failed to read them. */
export function hasReadTags(record: ResourceState, key: string, read: Readonly<Bag>): boolean {
  const known = withFailedTagCaptureUnread(record, read);
  return !unreadAtCaptureOf(known).some((name) => unreadKeyOf(name) === key);
}

/** The properties with tags that a write changed. */
export function changedTagKeys(
  resourceType: string,
  before: readonly Readonly<Bag>[],
  after: Readonly<Bag> | undefined
): string[] {
  const keys = new Set([...before, after ?? {}].flatMap((bag) => Object.keys(bag)));
  return [...keys].filter(
    (key) =>
      (isTagListKey(key) || holdsNestedTags(resourceType, key)) &&
      before.some((bag) => keyOrderFreeJson(bag[key]) !== keyOrderFreeJson(after?.[key]))
  );
}

/**
 * `baseline` with each tag of `key` no write sent as AWS holds it where that is the template's value,
 * else as the earlier baseline has it.
 */
export function withUnsentTags(baseline: Bag, args: UnsentTagsArgs): Bag {
  const { resourceType, key, earlier } = args;
  if (isTagListKey(key)) return withUnsentTagsOfOne(baseline, { ...args, holder: OWN_TAGS });
  const holdersOf = (bag: Readonly<Bag> | undefined) => nestedTagHolders(resourceType, key, bag);
  const [read, after, was] = [args.read, args.after, earlier].map(holdersOf);
  const starts = args.before.map(holdersOf);
  return mapNestedTagHolders(resourceType, key, baseline, (holder, address) => {
    const [live, declared] = [read!.get(address), after!.get(address)];
    const before = starts.flatMap((bags): Bag[] => (bags.has(address) ? [bags.get(address)!] : []));
    // The write made one that a start lacks, with all its tags.
    if (!live || !declared || before.length < starts.length) return holder;
    if (!showsNestedTags(resourceType, address, live)) return holder;
    const then = was!.get(address);
    const wasDeclared = before.every((bag) => hasOwnKey(bag, 'Tags') && bag['Tags'] != null);
    const isShown = showsNestedTags(resourceType, address, then, wasDeclared);
    // A baseline that lacks declared tags did not read them: they were the template's.
    const fromTemplate =
      earlier !== undefined && wasDeclared ? { Tags: before[0]!['Tags'] } : undefined;
    return withUnsentTagsOfOne(holder, {
      key: 'Tags',
      read: live,
      before,
      after: declared,
      earlier: isShown ? then : fromTemplate,
      holder: address,
      sends: args.sends,
    });
  });
}

function withUnsentTagsOfOne(baseline: Bag, args: OneListArgs): Bag {
  const { key, read } = args;
  const [declared, live, stored] = [args.after, read, args.earlier].map((bag) => tagsOf(bag, key));
  // A list with a mask in it says neither which tags it had nor what they held.
  const earlier = stored === undefined ? undefined : args.earlier;
  const was = stored ?? new Map<string, Tag>();
  const starts = args.before.map((bag) => tagsOf(bag, key));
  if (!declared || !live || starts.includes(undefined)) return baseline;
  const isSent = (name: string): boolean => isSentFrom(starts, declared, name);
  // An answer without any tag that lacks one just sent does not show tags at all.
  if (!hasOwnKey(read, key) && [...declared.keys()].some(isSent)) return baseline;
  const removed = tagsRemovedIn(args.sends ?? [], args.holder, new Set(declared.keys()));
  const lists = [declared, was, ...starts].map((tags) => [...tags!.values()]);
  const isBesideSecret = lists.some((tags) => tags.some(isSecret));
  // Beside a secret, an earlier text that nothing shows any more can be its value of before a rotation.
  const isStale = (then: Tag | undefined, now: Tag | undefined, own?: Tag): boolean =>
    then !== undefined &&
    isBesideSecret &&
    ![now, own].some((tag) => tag !== undefined && sameTag(then, tag, false));
  const wanted = new Map<string, Tag | undefined>();
  for (const name of new Set([...declared.keys(), ...live.keys(), ...was.keys()])) {
    if (isSent(name) || (isServiceManagedTagKey(name) && !declared.has(name))) continue;
    const [own, now, then] = [declared.get(name), live.get(name), was.get(name)];
    // An unresolved value could never equal what AWS holds.
    if (isSecret(own)) continue;
    const isKnown = earlier !== undefined && !isSecret(then) && !isStale(then, now, own);
    if (own !== undefined) {
      const holdsOwn = now !== undefined && sameTag(own, now, false);
      wanted.set(name, holdsOwn ? now : isKnown ? then : own);
    } else if (isKnown && (now !== undefined || removed?.has(name) === false)) {
      // With no tag plan, one AWS lacks can be gone because the write replaced every tag.
      wanted.set(name, then);
    }
  }
  return withTags(baseline, key, wanted, [read[key], earlier?.[key], args.after?.[key]], declared);
}

/**
 * `earlier` with a mask at each undeclared tag of a map that a write of it changed, where a secret is
 * beside it and AWS holds another text now: the earlier one can be a secret of before a rotation.
 */
export function withStaleTagsMasked(
  earlier: Readonly<Bag>,
  {
    resourceType,
    read,
    before,
    after,
  }: Pick<UnsentTagsArgs, 'resourceType' | 'read' | 'before' | 'after'>
): Bag {
  let out: Bag = { ...earlier };
  for (const key of changedTagKeys(resourceType, before, after)) {
    if (!isTagListKey(key) || Array.isArray(earlier[key])) continue;
    const [was, declared, live] = [earlier, after, read].map((bag) => tagsOf(bag, key));
    if (!was || !declared || ![was, declared].some((tags) => [...tags.values()].some(isSecret))) {
      continue;
    }
    const stale = [...was].filter(
      ([name, then]) => !declared.has(name) && !sameTag(then, live?.get(name), false)
    );
    const masks = stale.map(([name]): [string, Tag] => [name, { value: SECRET_MASK }]);
    out = withTags(out, key, new Map(masks), [earlier[key]]);
  }
  return out;
}

/**
 * `spelled`: the first that holds anything says whether tags are a list or a map. A changed list takes
 * the order of `declared`: redaction finds the secrets of a nested list by position.
 */
function withTags(
  bag: Bag,
  key: string,
  wanted: ReadonlyMap<string, Tag | undefined>,
  spelled: readonly unknown[],
  declared: ReadonlyMap<string, Tag> = new Map()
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
    const inOrder = [...declared.keys()].filter((name) => held.has(name));
    const list = [...new Set([...inOrder, ...held.keys()])].map((Key) => {
      const tag = held.get(Key)!;
      return 'entry' in tag ? structuredClone(tag.entry) : { Key, Value: tag.value };
    });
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
  { resourceType, key, before, after }: Omit<UnsentTagsArgs, 'read' | 'earlier' | 'sends'>
): Bag {
  if (!isTagListKey(key)) {
    const holdersOf = (bag: Readonly<Bag> | undefined) => nestedTagHolders(resourceType, key, bag);
    const [later, declared, starts] = [holdersOf(newer), holdersOf(after), before.map(holdersOf)];
    return mapNestedTagHolders(resourceType, key, { ...older }, (holder, address) => {
      const [now, own] = [later.get(address), declared.get(address)];
      const bags = starts.flatMap((at): Bag[] => (at.has(address) ? [at.get(address)!] : []));
      if (!now || !own || bags.length < starts.length) return holder;
      if (![now, holder].every((bag) => showsNestedTags(resourceType, address, bag))) return holder;
      const one = { resourceType, key: 'Tags', before: bags, after: own };
      return withNewerUnsentTags(holder, now, one);
    });
  }
  const declared = tagsOf(after, key);
  const starts = before.map((bag) => tagsOf(bag, key));
  const [now, then] = [tagsOf(newer, key), tagsOf(older, key)];
  if (!declared || !now || !then || starts.includes(undefined)) return { ...older };
  const wanted = new Map<string, Tag | undefined>();
  for (const name of new Set([...now.keys(), ...then.keys()])) {
    if (
      !isSentFrom(starts, declared, name) &&
      !isSecret(now.get(name)) &&
      !isSecret(then.get(name))
    ) {
      wanted.set(name, now.get(name));
    }
  }
  return withTags({ ...older }, key, wanted, [older[key], newer[key]]);
}
