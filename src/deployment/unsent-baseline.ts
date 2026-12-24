/**
 * What an in-place write did not send keeps the earlier baseline where drift would report a
 * difference: the read right after the write may hold a change made outside cdkd.
 */
import { undeclaredEmptyComparedDriftKeys } from '../cli/commands/drift/baseline-keys.js';
import { isServiceManagedTagKey, isTagListKey } from '../cli/commands/drift/revert-merge.js';
import { elbv2AttributeKeys } from '../provisioning/elbv2-attributes-patch.js';
import { propertyScrutinies } from '../analyzer/security-changes/scrutiny.js';
import { undeclaredGrantDriftKeys } from '../analyzer/drift-undeclared-grants.js';
import type { PropertyDrift } from '../analyzer/drift-calculator.js';
import { keyOrderFreeJson } from './deploy-value-equality.js';
import { hasOwnKey } from '../utils/own-keys.js';
import type { ResourceProvider } from '../types/resource.js';
import { withMirroredMembers } from './mirrored-members.js';
import { valueAtIndexed } from '../provisioning/cc-patch-model.js';
import { maskedLeafCoordinatesOf } from './secret-redaction.js';
import {
  type ExpectedBaseline,
  type ExpectedBaselineArgs,
  compare,
  groupByKey,
  keysNeverSeeded,
  secretBearingKey,
  seedExpected,
  seedKey,
  setOwn,
  tagMap,
} from './expected-baseline.js';

type Bag = Record<string, unknown>;

/** Beside `propertyScrutinies`: who can reach the resource, which AWS never changes by itself. */
const ACCESS_KEYS: readonly string[] = [
  'AccessPolicies',
  'MapPublicIpOnLaunch',
  'OwnershipControls',
  'PublicAccessBlockConfiguration',
  'PubliclyAccessible',
  'ResourcePolicy',
];

/** The undeclared keys to keep. AWS may move any other with a value the write sent. */
export function keptUndeclaredKeys(resourceType: string, declared: Bag | undefined): string[] {
  return [
    ...undeclaredGrantDriftKeys(resourceType, declared),
    ...undeclaredEmptyComparedDriftKeys(resourceType),
    ...Object.keys(propertyScrutinies(resourceType)),
    ...ACCESS_KEYS,
  ].filter((key) => !hasOwnKey(declared ?? {}, key));
}

const at = (bag: Bag | undefined, key: string): string | undefined =>
  keyOrderFreeJson(bag !== undefined && hasOwnKey(bag, key) ? bag[key] : undefined);

/** The declared keys, and `keptUndeclaredKeys`, that a write from `before` to `after` left alone. */
export function unsentKeys(
  resourceType: string,
  before: Bag | undefined,
  after: Bag | undefined
): Set<string> {
  if (before === undefined || after === undefined) return new Set();
  const unsent = Object.keys(after).filter(
    (key) => hasOwnKey(before, key) && at(before, key) === at(after, key)
  );
  const undeclared = keptUndeclaredKeys(resourceType, after).filter(
    (key) => !hasOwnKey(before, key)
  );
  return new Set([...unsent, ...undeclared]);
}

/** Those of `keys` where the read is not the earlier baseline as it stands. */
export function keysReadDifferently(
  keys: ReadonlySet<string>,
  earlier: Bag | undefined,
  read: Bag
): Set<string> {
  return new Set(
    [...keys].filter(
      (key) =>
        earlier === undefined ||
        hasOwnKey(earlier, key) !== hasOwnKey(read, key) ||
        at(earlier, key) !== at(read, key)
    )
  );
}

/** The earlier baseline with AWS's value where cdkd's own update made AWS change it. */
export function withResetMembersAsRead(
  earlier: Bag,
  read: Bag,
  reset: readonly (readonly string[])[]
): Bag {
  if (reset.length === 0) return earlier;
  const out = structuredClone(earlier);
  for (const path of reset) {
    const last = path.at(-1)!;
    const holder = valueAtIndexed(out, path.slice(0, -1));
    if (!isBag(holder)) continue;
    // The record lists masked positions by path, so a masked member stays.
    if (maskedLeafCoordinatesOf(holder[last]).length > 0) continue;
    const now = valueAtIndexed(read, path);
    if (now === undefined) delete holder[last];
    else setOwn(holder, last, structuredClone(now));
  }
  return out;
}

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Member names only, so an id AWS generated again has the shape it had. */
function shapeOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shapeOf);
  if (!isBag(value)) return 0;
  return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, shapeOf(member)]));
}

/** Whether AWS holds `declared` there. It does not return every member. */
function holds(live: unknown, declared: unknown): boolean {
  if (Array.isArray(declared)) {
    return (
      Array.isArray(live) &&
      live.length === declared.length &&
      declared.every((own) => live.some((item) => holds(item, own)))
    );
  }
  if (isBag(declared)) {
    return (
      isBag(live) &&
      Object.keys(declared).every((key) => !hasOwnKey(live, key) || holds(live[key], declared[key]))
    );
  }
  return !isBag(live) && !Array.isArray(live) && String(live) === String(declared);
}

/** The entry of `declared` that `entry` is: the one it agrees with best. */
function declaredEntryOf(entry: Bag, declared: readonly unknown[]): unknown {
  const scores = declared.map((own) =>
    Object.entries(isBag(own) ? own : {})
      .filter(([key]) => hasOwnKey(entry, key))
      .reduce((sum, [key, value]) => sum + (holds(entry[key], value) ? 1 : -1), 0)
  );
  return declared[scores.indexOf(Math.max(...scores))];
}

/** Whether a member the template does not have changed in one entry, told apart by the template. */
function changesEntry(item: unknown, ...lists: [unknown, unknown, unknown]): boolean {
  if (!isBag(item)) return false;
  const [live, earlier, declared] = lists.map((list) => (Array.isArray(list) ? list : [])) as [
    unknown[],
    unknown[],
    unknown[],
  ];
  const own = declaredEntryOf(item, declared);
  const entriesOf = (list: unknown[]): Bag[] =>
    list.filter(isBag).filter((entry) => declaredEntryOf(entry, declared) === own);
  const [was, ...others] = entriesOf(earlier);
  if (own === undefined || was === undefined || others.length > 0 || entriesOf(live).length !== 1) {
    return false;
  }
  // AWS may generate an entry's `Id` again when the update sends every property.
  const { Id: _now, ...now } = item;
  const { Id: _then, ...then } = was;
  return addsMember(now, then, own);
}

function addsMember(live: unknown, earlier: unknown, declared: unknown): boolean {
  if (declared === undefined) return true;
  if (earlier === undefined) return false;
  if (Array.isArray(live)) {
    const known = new Set(
      [earlier, declared].flat(2).map((item) => keyOrderFreeJson(shapeOf(item)))
    );
    return live.some(
      (item) =>
        !known.has(keyOrderFreeJson(shapeOf(item))) || changesEntry(item, live, earlier, declared)
    );
  }
  if (!isBag(live) || !isBag(declared)) return false;
  const was = isBag(earlier) ? earlier : {};
  return [...Object.keys(live), ...Object.keys(was)].some((key) =>
    hasOwnKey(declared, key)
      ? addsMember(live[key], hasOwnKey(was, key) ? was[key] : undefined, declared[key])
      : at(live, key) !== at(was, key)
  );
}

/** Whether a reported difference is at a member the template does not have. */
function addsUndeclaredMember(change: PropertyDrift, declared: Bag): boolean {
  let expected: unknown = declared;
  for (const segment of change.keys ?? change.path.split('.')) {
    expected = isBag(expected) && hasOwnKey(expected, segment) ? expected[segment] : undefined;
  }
  return addsMember(change.awsValue, change.stateValue, expected);
}

/** `Tags` compares as a map whatever its spelling. An AWS service's own tags are not a user's. */
function addsUndeclaredTag(live: unknown, earlier: unknown, declared: unknown): boolean {
  const [now, was, own] = [tagMap(live), tagMap(earlier), tagMap(declared)];
  return [...(now ?? [])].some(
    ([key, value]) =>
      !isServiceManagedTagKey(key) && own?.has(key) !== true && was?.get(key) !== value
  );
}

const keyOf = (entry: unknown): unknown => (isBag(entry) ? entry['Key'] : undefined);

/** The earlier baseline with the live members `--revert` keeps, whose report it could never clear. */
function withMembersRevertKeeps(resourceType: string, earlier: Bag, read: Bag): Bag {
  const out = { ...earlier };
  const attributes = elbv2AttributeKeys(resourceType);
  for (const [key, was] of Object.entries(earlier)) {
    const live = hasOwnKey(read, key) ? read[key] : undefined;
    const isTags = isTagListKey(key);
    if (!isTags && !attributes.includes(key)) continue;
    const keeps = (name: unknown): boolean =>
      typeof name === 'string' && (!isTags || isServiceManagedTagKey(name));
    if (Array.isArray(was) && Array.isArray(live)) {
      const known = new Set(was.map(keyOf));
      const added = live.filter((entry) => keeps(keyOf(entry)) && !known.has(keyOf(entry)));
      if (added.length > 0) setOwn(out, key, [...(was as unknown[]), ...(added as unknown[])]);
    } else if (isTags && isBag(was) && isBag(live)) {
      const added = Object.entries(live).filter(([name]) => keeps(name) && !hasOwnKey(was, name));
      if (added.length > 0) setOwn(out, key, { ...was, ...Object.fromEntries(added) });
    }
  }
  return out;
}

/** AWS upgrades the part of a version a template leaves open: `15` holds `15.5`, `6.x` `6.2`. */
export const isWithinVersion = (live: unknown, declared: unknown): boolean =>
  typeof live === 'string' &&
  typeof declared === 'string' &&
  live.startsWith(`${declared.replace(/\.x$/, '')}.`);

type UnsentArgs = ExpectedBaselineArgs & { provider: ResourceProvider; unsent: Bag };

/** `record` carries the earlier baseline's markers, with the template's properties. */
export async function keepUnsent(args: UnsentArgs): Promise<ExpectedBaseline> {
  const { read } = args;
  const { resourceType } = args.record;
  const declared = args.record.properties ?? {};
  const earlier = withMembersRevertKeeps(resourceType, args.unsent, read);
  const mirrored =
    (await args.provider.getMirroredMembers?.(resourceType, declared, args.sentFrom ?? [], read)) ??
    [];
  const unsent = withMirroredMembers(
    earlier,
    read,
    mirrored,
    new Set(
      [...(args.keys ?? [])].filter(
        (key) =>
          args.byTemplate?.(key) !== true &&
          !secretBearingKey(args.record, read, key) &&
          !secretBearingKey(args.record, earlier, key)
      )
    )
  );
  const record = { ...args.record, observedProperties: unsent };
  // A mask cannot be compared with AWS's value, so only the template decides there.
  const byTemplate = new Set(
    [...(args.keys ?? [])].filter(
      (key) => args.byTemplate?.(key) === true || maskedLeafCoordinatesOf(unsent[key]).length > 0
    )
  );
  const keys = new Set([...(args.keys ?? [])].filter((key) => !byTemplate.has(key)));
  const reported = groupByKey(
    await compare({ ...args, record }, unsent, false),
    keys,
    unsent,
    read
  );
  const kept = new Set<string>();
  if (reported.size > 0) {
    const skipped = keysNeverSeeded(record, read);
    const differing = groupByKey(
      await compare({ ...args, record }, declared, true),
      keys,
      declared,
      read
    );
    const holdsDeclared = (key: string, changes: readonly PropertyDrift[]): boolean => {
      if (secretBearingKey(record, read, key) || secretBearingKey(record, unsent, key))
        return false;
      if (key === 'EngineVersion' && isWithinVersion(read[key], declared[key])) return true;
      const against = differing.get(key);
      if (
        against !== undefined &&
        seedKey(structuredClone(read), read, declared, key, against, record.resourceType) !== 'same'
      ) {
        return false;
      }
      return isTagListKey(key) && tagMap(read[key]) !== undefined
        ? !addsUndeclaredTag(read[key], unsent[key], declared[key])
        : !changes.some((change) => addsUndeclaredMember(change, declared));
    };
    for (const [key, changes] of reported) {
      if (!skipped.has(key) && !holdsDeclared(key, changes)) kept.add(key);
    }
  }
  const baseline = kept.size > 0 ? { ...read } : read;
  for (const key of kept) {
    if (hasOwnKey(unsent, key)) setOwn(baseline, key, structuredClone(unsent[key]));
    else delete baseline[key];
  }
  if (byTemplate.size === 0) {
    return { baseline, seeded: [...kept].sort(), unseeded: [], compared: true };
  }
  const { unsent: _compared, ...rest } = args;
  const seeded = await seedExpected({
    ...rest,
    read: baseline,
    against: 'template',
    keys: byTemplate,
    proof: unsent,
  });
  return { ...seeded, seeded: [...kept, ...seeded.seeded].sort() };
}
