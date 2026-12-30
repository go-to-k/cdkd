/**
 * Many services take the changed members of a property alone, so the read after a write can show a
 * change made outside cdkd at every other member. `unsent-baseline.ts` decides whole properties,
 * `unsent-tags.ts` tags; this decides each other member of a property the write changed.
 */
import { type RecordedSecretValues, resolvedPlaintextOf } from './secret-redaction/pairs.js';
import { dynamicReferenceSpans } from './secret-redaction/redact-path/reference-tokens.js';
import { scalarTypeTreeFor } from '../provisioning/schema-scalar-coerce.js';
import { alignMapKeys } from '../analyzer/drift-map-keys.js';
import { isTagListKey } from '../cli/commands/drift/revert-merge.js';
import { elbv2AttributeKeys } from '../provisioning/elbv2-attributes-patch.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { keyOrderFreeJson } from './deploy-value-equality.js';
import {
  type ExpectedBaselineArgs,
  compare,
  groupByKey,
  isIntrinsic,
  secretBearingKey,
  setOwn,
} from './expected-baseline.js';
import { type GrantMembers, grantMembersOf, grantsOthersWrite } from './outside-members.js';
import { repickedMembers, withMirroredEntries, withMirroredMembers } from './mirrored-members.js';
import {
  mentionsMask,
  valueMentionsDynamicReference,
} from './secret-redaction/recorded-secrecy.js';

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isScalar = (value: unknown): value is string | number | boolean =>
  ['string', 'number', 'boolean'].includes(typeof value);
const memberOf = (value: unknown, key: string): unknown =>
  isBag(value) && hasOwnKey(value, key) ? value[key] : undefined;
const same = (a: unknown, b: unknown): boolean =>
  a === undefined || b === undefined ? a === b : keyOrderFreeJson(a) === keyOrderFreeJson(b);
const isSecret = (value: unknown): boolean =>
  mentionsMask(value) || valueMentionsDynamicReference(value);

/** Whether AWS holds `declared` there. It fills in members and may order a list its own way. */
function agrees(live: unknown, declared: unknown): boolean {
  if (Array.isArray(declared)) {
    return (
      Array.isArray(live) &&
      live.length === declared.length &&
      declared.every((own) => live.some((item) => agrees(item, own)))
    );
  }
  if (isBag(declared)) {
    return (
      isBag(live) &&
      Object.keys(declared).every(
        (key) => !hasOwnKey(live, key) || agrees(live[key], declared[key])
      )
    );
  }
  return isScalar(live) && String(live) === String(declared);
}

/** Whether AWS can hold `declared` as `live`: with no earlier read to say how it spells a value. */
function mayBeRespelled(live: unknown, declared: unknown): boolean {
  if (!isScalar(live) || !isScalar(declared)) return true;
  if (typeof live !== 'string' || typeof declared !== 'string') return false;
  const [short, long] = [live.toLowerCase(), declared.toLowerCase()].sort(
    (a, b) => a.length - b.length
  ) as [string, string];
  if (short === long || short.startsWith('arn:') !== long.startsWith('arn:')) return true;
  // One can be a part of the other: the name in a URL or a path, a version, a DNS name's last dot.
  const at = short === '' ? -1 : long.lastIndexOf(short);
  if (at < 0 || /[a-z0-9]/.test(long[at - 1] ?? '')) return false;
  const rest = long.slice(at + short.length);
  return /^(?:[^a-z0-9]*|[.:]\d.*)$/.test(rest) || (/^[^a-z0-9]/.test(rest) && !/[./]/.test(short));
}

/** A map where AWS answers what it read at the identity provider beside the declared details. */
export const DERIVED_MEMBERS: Readonly<Record<string, string>> = {
  'AWS::Cognito::UserPoolIdentityProvider': 'ProviderDetails',
  'AWS::WorkSpacesWeb::IdentityProvider': 'IdentityProviderDetails',
};

/** What the walk does with a member no write sent. */
type Rule =
  /** As AWS holds it where that is the template's value, else as the earlier baseline has it. */
  | 'expected'
  /** The same, where the drift comparator found nothing the template declares to differ. */
  | 'undeclared-only'
  /** As the other baseline has it: `live` is the older one, `earlier` the newer. */
  | 'newer'
  /** As declared, and without what no template has. */
  | 'declared';

interface Walk {
  rule: Rule;
  /** Whether an earlier baseline says what AWS held. */
  isKnown: boolean;
  /** A secret is in the property, so an earlier text can be its value of before a rotation. */
  isBesideSecret: boolean;
  /** AWS adds entries to this list when it adds a feature. */
  addsEntries: boolean;
  /** AWS derives members of this map from the values sent. */
  derivesMembers: boolean;
  /** `outside-members.ts` decides which members were added outside cdkd. */
  grants: GrantMembers | undefined;
  /** Entries other resources write: how AWS holds them now is their matter. */
  ofOthers?: ReadonlySet<string> | undefined;
}

interface Node {
  /** What the baseline holds so far, kept where nothing below decides. */
  base: unknown;
  live: unknown;
  earlier: unknown;
  declared: unknown;
  /** What each write started from, the last write first. */
  starts: readonly unknown[];
  /** Of the generated scalar types: `{}` is a map with free names, `[]` a list. */
  schema: unknown;
}

const isUnsent = ({ declared, starts }: Node): boolean =>
  declared !== undefined && starts.every((start) => same(start, declared));

/** A member the template declares and no write sent. */
function unsentScalar(
  { base, live, earlier, declared }: Node,
  walk: Walk,
  isNamed: boolean
): unknown {
  if (walk.rule === 'declared') return declared;
  if (walk.rule === 'newer') return walk.isKnown && !isSecret(earlier) ? earlier : live;
  if (walk.rule === 'undeclared-only' || agrees(live, declared)) return live;
  if (walk.isKnown && !walk.isBesideSecret && !isSecret(earlier)) {
    // AWS did not show one, so nothing says how it spells it.
    if (earlier !== undefined || isNamed) return earlier;
  }
  // AWS keeps the text of a map with free names. A baseline that differs already was judged before.
  const mayBeSame = !isNamed && same(base, live) && mayBeRespelled(live, declared);
  return mayBeSame ? live : declared;
}

/** A member the template does not declare, in a place no write sent. */
function undeclared(live: unknown, earlier: unknown, walk: Walk): unknown {
  if (walk.rule === 'declared') return undefined;
  if (!walk.isKnown || isSecret(earlier) || isSecret(live)) return live;
  if (walk.rule === 'newer') return earlier;
  // One AWS lacks can be gone because the write replaced the property.
  if (live === undefined || same(live, earlier)) return live;
  return earlier !== undefined && walk.isBesideSecret ? live : earlier;
}

/** AWS may generate these again when an update sends the whole property. */
const isGenerated = (name: string): boolean => /(?:Id|Arn|ARN)$/.test(name);

/** The value of the baseline at a node; undefined leaves it out. */
function settle(node: Node, walk: Walk, isNamed = false): unknown {
  const { base, live, earlier, declared, starts } = node;
  if (isIntrinsic(declared) || starts.some(isIntrinsic)) return base;
  if (isBag(live) && isBag(declared)) return settleBag(node, walk);
  if (Array.isArray(live) && Array.isArray(declared)) return settleList(node, walk);
  if (isSecret(declared)) return base;
  if (!isUnsent(node)) {
    // An unfinished deploy sent it before the last write: only the template says.
    if (starts.length < 2 || !same(starts[0], declared)) return base;
    return settle({ ...node, starts: [starts[0]] }, { ...walk, isKnown: false }, isNamed);
  }
  // One AWS never showed may be write-only, but not one name of a map.
  if (live === undefined && earlier === undefined && (walk.isKnown || !isNamed)) {
    return walk.rule === 'declared' ? declared : base;
  }
  if (walk.isKnown && same(live, earlier) && walk.rule !== 'declared') return live;
  return unsentScalar(node, walk, isNamed);
}

/** The starts of one member, or of the last write alone where an earlier one sent the member first. */
function startsOf(
  all: readonly unknown[],
  walk: Walk
): { starts: readonly unknown[]; walk: Walk } | undefined {
  if (all.every((start) => start !== undefined)) return { starts: all, walk };
  if (all[0] === undefined) return undefined;
  return { starts: [all[0]], walk: { ...walk, isKnown: false } };
}

function settleBag(node: Node, walk: Walk): unknown {
  const { base, live, earlier, declared, schema } = node;
  if (!isBag(base)) return base;
  const own = declared as Bag;
  const entries = memberOf(schema, '{}');
  const isMap = entries !== undefined;
  // A read of another shape says nothing about the members.
  const inside = { ...walk, isKnown: walk.isKnown && isBag(earlier) };
  const isWholeUnsent = isUnsent(node);
  let out = base;
  const names = [base, live as Bag, own, isBag(earlier) ? earlier : {}].flatMap(Object.keys);
  for (const key of new Set(names)) {
    const held = [own[key], memberOf(live, key), memberOf(earlier, key)];
    const isTagList = !isMap && isTagListKey(key);
    if (isTagList && held.some((value) => value !== undefined && !isScalar(value))) continue;
    const at = {
      base: memberOf(base, key),
      live: memberOf(live, key),
      earlier: memberOf(earlier, key),
    };
    const all = node.starts.map((start) => memberOf(start, key));
    let next = at.base;
    if (hasOwnKey(own, key)) {
      const from = startsOf(all, inside);
      if (from !== undefined) {
        const member = { ...at, declared: own[key], starts: from.starts };
        next = settle({ ...member, schema: entries ?? memberOf(schema, key) }, from.walk, isMap);
      }
    } else if (
      all.every((start) => start === undefined) &&
      // AWS may move any other with a value the write sent.
      (isMap ? !walk.derivesMembers : isWholeUnsent && !isGenerated(key))
    ) {
      next = undeclared(at.live, at.earlier, inside);
    }
    if (same(next, at.base)) continue;
    if (out === base) out = { ...base };
    if (next === undefined) delete out[key];
    else setOwn(out, key, structuredClone(next));
  }
  return out;
}

type NameOf = (entry: unknown) => string | undefined;

/** The members, one or two, that tell the entries of every list apart, best those of a known entry. */
function entryNames(lists: readonly (readonly unknown[])[], declared: readonly Bag[]): NameOf {
  const all = lists.flat();
  // A masked text names nothing.
  const isMasked = all.some(mentionsMask);
  if (all.every(isScalar)) return (entry) => (isMasked ? undefined : String(entry));
  if (!all.every(isBag)) return () => undefined;
  const members = Object.keys(declared[0] ?? {}).filter((key) =>
    all.every((entry) => isScalar(entry[key]) && !mentionsMask(entry[key]))
  );
  const pairs = members.flatMap((a, i) => members.slice(i + 1).map((b) => [a, b]));
  const nameBy =
    (by: readonly string[]): NameOf =>
    (entry) =>
      JSON.stringify(by.map((key) => String((entry as Bag)[key])));
  const options = [...members.map((key) => [key]), ...pairs]
    .filter((by) => lists.every((list) => new Set(list.map(nameBy(by))).size === list.length))
    .map((by) => {
      const own = new Set(declared.map(nameBy(by)));
      const isName = by.every((key) => /(?:Id|Key|Name|Region|Path|Method)$/.test(key));
      return { by, score: all.filter((entry) => own.has(nameBy(by)(entry))).length, isName };
    })
    .sort(
      (a, b) =>
        Number(b.isName) - Number(a.isName) || b.score - a.score || a.by.length - b.by.length
    );
  if (options.length > 0) return nameBy(options[0]!.by);
  if (isMasked) return () => undefined;
  // No member does: an entry is the declared one AWS holds as it is, else only itself.
  return (entry) => {
    const own = declared.findIndex((item) => agrees(entry, item));
    return own < 0 ? keyOrderFreeJson(entry) : `declared ${own}`;
  };
}

function settleList(node: Node, walk: Walk): unknown {
  const { base } = node;
  const [live, declared] = [node.live as unknown[], node.declared as unknown[]];
  const starts = node.starts.filter(Array.isArray) as unknown[][];
  if (!Array.isArray(base) || starts.length < node.starts.length) return base;
  const earlier =
    walk.isKnown && Array.isArray(node.earlier) ? (node.earlier as unknown[]) : undefined;
  const lists = [base as unknown[], live, declared, ...starts, earlier ?? []];
  if (lists.some((list) => list.some((entry) => isIntrinsic(entry) || entry === null))) return base;
  const nameOf = walk.grants?.identityOf ?? entryNames(lists, declared.filter(isBag));
  const byName = (list: readonly unknown[]): Map<string | undefined, unknown> =>
    new Map(list.map((entry) => [nameOf(entry), entry]));
  const [held, now, own, was] = [base as unknown[], live, declared, earlier ?? []].map(byName) as [
    Map<string, unknown>,
    Map<string, unknown>,
    Map<string, unknown>,
    Map<string, unknown>,
  ];
  const from = starts.map(byName) as Map<string, unknown>[];
  const named = [held, now, own, was, ...from];
  const sizes = [...lists.slice(0, 3), earlier ?? [], ...starts].map((list) => list.length);
  if (named.some((entries, i) => entries.size < sizes[i]!)) return base;
  if (named.some((entries) => (entries as Map<unknown, unknown>).has(undefined))) return base;
  const isInStart = (name: string): boolean => from.some((bag) => bag.has(name));
  const isSent = (name: string): boolean => !same(from[0]!.get(name), own.get(name));
  // An entry just sent that AWS does not show may be one it spells its own way, unless it held that
  // very name before.
  const showsSent = [...own.keys()].every(
    (name) => !isSent(name) || now.has(name) || (earlier !== undefined && was.has(name))
  );
  const unexplained = [...now.keys()].some(
    (name) => !own.has(name) && !isInStart(name) && !was.has(name)
  );
  const isUnsentByAll = (name: string): boolean =>
    from.every((bag) => same(bag.get(name), own.get(name)));
  // Its removal was accepted. A read of grants is never partial.
  const isAcceptedGone = (name: string): boolean =>
    walk.grants !== undefined && earlier !== undefined && !was.has(name) && isUnsentByAll(name);
  const inside = { ...walk, grants: undefined, isKnown: earlier !== undefined };
  const schema = memberOf(node.schema, '[]');
  const isAddedByAws = walk.addsEntries && walk.rule !== 'declared';
  const leavesAdded = walk.grants !== undefined && walk.rule !== 'declared';
  const out = new Map(held);
  const put = (name: string, value: unknown): void => {
    if (value === undefined) out.delete(name);
    else out.set(name, value);
  };
  for (const [name, entry] of now) {
    if (own.has(name)) {
      const by = startsOf(
        from.map((bag) => bag.get(name)),
        // The earlier baseline may lack an entry because it was unread (a replica in another Region),
        // and `--revert` removes what the baseline lacks: only the template says.
        { ...inside, isKnown: inside.isKnown && was.has(name) }
      );
      if (by === undefined) continue;
      if (walk.rule === 'newer' && isAcceptedGone(name)) {
        out.delete(name);
        continue;
      }
      const at = { base: held.get(name) ?? entry, live: entry, earlier: was.get(name) };
      put(name, settle({ ...at, declared: own.get(name), starts: by.starts, schema }, by.walk));
    } else if (walk.ofOthers?.has(keyOrderFreeJson(entry)) === true) {
      continue;
    } else if (!isInStart(name) && showsSent && (was.has(name) || !(leavesAdded || isAddedByAws))) {
      put(name, undeclared(entry, was.get(name), inside));
    }
  }
  for (const [name, entry] of own) {
    if (now.has(name) || isSent(name) || walk.rule === 'undeclared-only') continue;
    if (walk.rule === 'expected' && isAcceptedGone(name)) {
      out.delete(name);
      continue;
    }
    const isKnownHeld = earlier !== undefined && isUnsentByAll(name) && was.has(name);
    if (!(showsSent || isKnownHeld) || isSecret(entry)) continue;
    if (walk.rule === 'declared') put(name, entry);
    else if (earlier === undefined || !isUnsentByAll(name)) {
      if (!unexplained || was.has(name)) put(name, entry);
    } else if (was.has(name)) put(name, walk.isBesideSecret ? entry : was.get(name));
  }
  if (walk.rule === 'newer') {
    for (const [name, entry] of was) {
      if (!now.has(name) && !own.has(name) && !isInStart(name) && !isSecret(entry))
        put(name, entry);
    }
  }
  // An order the write did not change is AWS's own. Where it added an entry, that one has a place.
  const isTemplateOrder =
    walk.rule === 'declared' &&
    same(
      [...own.keys()],
      [...from[0]!.keys()].filter((name) => own.has(name))
    );
  const isAsHeld =
    out.size === held.size && [...out].every(([name, entry]) => same(entry, held.get(name)));
  if (isAsHeld && !isTemplateOrder) return base;
  // Drift can compare a list in AWS's order. Redaction finds the secrets of one by position.
  const names =
    walk.isBesideSecret || isTemplateOrder
      ? [...new Set([...own.keys(), ...out.keys()])].filter((name) => out.has(name))
      : inOrderOf([...held.keys()], [...out.keys()], [...was.keys()], [...own.keys()]);
  return structuredClone(names.map((name) => out.get(name)));
}

/** `names` as `held` orders them, with each other one after what precedes it in `was` or `own`. */
function inOrderOf(held: string[], names: string[], was: string[], own: string[]): string[] {
  const wanted = new Set(names);
  const out = held.filter((name) => wanted.has(name));
  for (const name of [...was, ...own, ...names]) {
    if (!wanted.has(name) || out.includes(name)) continue;
    const orders = [was, own].filter((order) => order.includes(name));
    const near = (pick: (order: string[], at: number) => string | undefined): string | undefined =>
      orders.map((order) => pick(order, order.indexOf(name))).find((one) => one !== undefined);
    const before = near((order, at) => order.slice(0, at).findLast((one) => out.includes(one)));
    const after = near((order, at) => order.slice(at + 1).find((one) => out.includes(one)));
    if (before !== undefined) {
      let at = out.indexOf(before) + 1;
      // One the earlier baseline does not place stands where the template has it.
      const isPlacedBefore = (one: string | undefined): boolean =>
        one !== undefined && !was.includes(one) && own.slice(0, own.indexOf(name)).includes(one);
      while (isPlacedBefore(out[at])) at++;
      out.splice(at, 0, name);
    } else if (after !== undefined) out.splice(out.indexOf(after), 0, name);
    else out.push(name);
  }
  return out;
}

/** `start` with each secret reference as this run resolved it; a reference it did not resolve stays. */
export function withSecretsResolved(
  start: unknown,
  secrets: RecordedSecretValues | undefined
): unknown {
  if (secrets === undefined) return start;
  if (typeof start === 'string') {
    let [out, from] = ['', 0];
    for (const { start: at, end } of dynamicReferenceSpans(start)) {
      const token = start.slice(at, end);
      const plain =
        resolvedPlaintextOf(secrets, token) ??
        [...secrets].find(([, expression]) => expression === token)?.[0];
      out += start.slice(from, at) + (plain ?? token);
      from = end;
    }
    return out + start.slice(from);
  }
  if (Array.isArray(start)) return start.map((item) => withSecretsResolved(item, secrets));
  if (!isBag(start)) return start;
  return Object.fromEntries(
    Object.entries(start).map(([key, value]) => [key, withSecretsResolved(value, secrets)])
  );
}

/** The declared properties, but tags, whose value a write changed from another list or object. */
export function changedMemberKeys(
  before: readonly Readonly<Bag>[],
  after: Readonly<Bag> | undefined
): string[] {
  const holdsMembers = (value: unknown): boolean => typeof value === 'object' && value !== null;
  return Object.keys(after ?? {}).filter(
    (key) =>
      !isTagListKey(key) &&
      holdsMembers(after![key]) &&
      holdsMembers(memberOf(before[0], key)) &&
      before.some((bag) => !same(memberOf(bag, key), after![key]))
  );
}

interface MemberArgs {
  resourceType: string;
  key: string;
  before: readonly Readonly<Bag>[];
  after: Readonly<Bag> | undefined;
}

function settleKey(
  { base, live }: Record<'base' | 'live', Readonly<Bag>>,
  earlier: Readonly<Bag> | undefined,
  { resourceType, key, before, after }: MemberArgs,
  schema: unknown,
  rule: Rule,
  isBesideSecret: boolean,
  ofOthersIn?: () => ReadonlySet<string>
): unknown {
  // An unfinished deploy can have added the property.
  const starts = before.map((bag) => memberOf(bag, key));
  const isAdded = starts.some((start) => start === undefined);
  const grants = grantMembersOf(resourceType, after ?? {}, key);
  return settle(
    {
      base: memberOf(base, key),
      live: memberOf(live, key),
      earlier: memberOf(earlier, key),
      declared: memberOf(after, key),
      starts: isAdded ? starts.slice(0, 1) : starts,
      schema: memberOf(schema, key),
    },
    {
      rule,
      isKnown: !isAdded && earlier !== undefined && hasOwnKey(earlier, key),
      isBesideSecret,
      addsEntries: elbv2AttributeKeys(resourceType).includes(key),
      derivesMembers: DERIVED_MEMBERS[resourceType] === key,
      grants,
      ofOthers: grants && ofOthersIn?.(),
    }
  );
}

export interface UnsentMembersArgs extends Pick<
  ExpectedBaselineArgs,
  'logicalId' | 'record' | 'provider' | 'readContext'
> {
  read: Readonly<Bag>;
  keys: readonly string[];
  /** The properties the writes started from, one bag per write, the last write first. */
  before: readonly Readonly<Bag>[];
  /** The earlier baseline as far as it shows a key. Without one, only the template says. */
  earlierOf: (key: string) => Readonly<Bag> | undefined;
}

/**
 * `baseline` with each member of `keys` that no write sent as AWS holds it where that is the
 * template's value, else as the earlier baseline has it. Only where drift then reports the property.
 */
export async function withUnsentMembers(
  given: Bag,
  args: UnsentMembersArgs
): Promise<{ baseline: Bag; kept: string[] }> {
  const { record, provider, logicalId, readContext, earlierOf } = args;
  const after = record.properties;
  const aligned = (bag: Readonly<Bag>): Bag => alignMapKeys(record.resourceType, after ?? {}, bag);
  const [baseline, read] = [aligned(given), aligned(args.read)];
  const keys = args.keys.filter((key) => hasOwnKey(baseline, key));
  if (keys.length === 0 || provider === undefined) return { baseline: given, kept: [] };
  const schema = await scalarTypeTreeFor(record.resourceType);
  const mirrored = [
    ...((await provider.getMirroredMembers?.(
      record.resourceType,
      after ?? {},
      args.before,
      read
    )) ?? []),
    ...repickedMembers(record, args.before),
  ];
  const beside = [after ?? {}, ...args.before, given, earlierOf('Listeners') ?? {}];
  const [declared = {}, ...before] = [after ?? {}, ...args.before].map((bag) =>
    withMirroredEntries(record.resourceType, bag, [], { earlier: bag, read, beside }, new Set(keys))
  );
  const settled = (rule: Rule, of: readonly string[]): Map<string, unknown> => {
    const out = new Map<string, unknown>();
    for (const key of of) {
      const recorded = earlierOf(key);
      const earlier =
        recorded && withMirroredMembers(aligned(recorded), read, mirrored, new Set([key]));
      const isBesideSecret =
        secretBearingKey(record, read, key) ||
        [after, earlier, ...before].some((bag) => isSecret(memberOf(bag, key)));
      const one = { resourceType: record.resourceType, key, before, after: declared };
      const next = settleKey(
        { base: baseline, live: read },
        earlier,
        one,
        schema,
        rule,
        isBesideSecret,
        () => grantsOthersWrite(record, read, key, readContext)
      );
      if (!same(next, baseline[key])) out.set(key, next);
    }
    return out;
  };
  const wanted = settled('expected', keys);
  if (wanted.size === 0) return { baseline: given, kept: [] };
  const reportedAgainst = async (bag: Bag, isTemplate: boolean): Promise<ReadonlySet<string>> => {
    const changes = await compare(
      {
        logicalId,
        // An addition is reported where the record's own baseline lacks it.
        record: isTemplate ? record : { ...record, observedProperties: bag },
        provider,
        read,
        ...(readContext !== undefined && { readContext }),
      },
      bag,
      isTemplate
    );
    return new Set(groupByKey(changes, new Set(wanted.keys()), bag, read).keys());
  };
  const withWanted = (): Bag => {
    const out = { ...baseline };
    for (const [key, value] of wanted) setOwn(out, key, value);
    return out;
  };
  try {
    const differing = await reportedAgainst(after ?? {}, true);
    const held = [...wanted.keys()].filter((key) => !differing.has(key));
    for (const key of held) wanted.delete(key);
    for (const [key, value] of settled('undeclared-only', held)) wanted.set(key, value);
    if (wanted.size === 0) return { baseline: given, kept: [] };
    const reported = await reportedAgainst(withWanted(), false);
    // Where the baseline already holds another value than AWS, one that agrees with AWS counts too.
    for (const key of [...wanted.keys()]) {
      if (!reported.has(key) && same(baseline[key], read[key])) wanted.delete(key);
    }
  } catch {
    // Uncompared, a difference is kept rather than hidden.
  }
  return wanted.size === 0
    ? { baseline: given, kept: [] }
    : { baseline: withWanted(), kept: [...wanted.keys()].sort() };
}

/** `older` with the members no write sent as `newer`, a later baseline of the resource, has them. */
export async function withNewerUnsentMembers(
  older: Readonly<Bag>,
  newerOf: (key: string) => Readonly<Bag> | undefined,
  args: Omit<MemberArgs, 'key'>,
  isSkipped: (key: string) => boolean
): Promise<Bag> {
  const merged = await newerMembersOf(older, newerOf, args, isSkipped);
  // The newer one shows what the reverted write moved at a property it did not send.
  const keys = new Set(Object.keys(merged));
  const sides = { earlier: merged, read: merged };
  return withMirroredEntries(args.resourceType, args.after ?? {}, args.before, sides, keys);
}

async function newerMembersOf(
  older: Readonly<Bag>,
  newerOf: (key: string) => Readonly<Bag> | undefined,
  { resourceType, before, after }: Omit<MemberArgs, 'key'>,
  isSkipped: (key: string) => boolean
): Promise<Bag> {
  const keys = changedMemberKeys(before, after).filter(
    (key) => !isSkipped(key) && hasOwnKey(older, key)
  );
  if (keys.length === 0) return { ...older };
  const aligned = (bag: Readonly<Bag>): Bag => alignMapKeys(resourceType, after ?? {}, bag);
  const base = aligned(older);
  const out: Bag = { ...base };
  const schema = await scalarTypeTreeFor(resourceType);
  for (const key of keys) {
    const given = newerOf(key);
    const newer = given && aligned(given);
    // The record lists masked positions by path.
    if (newer === undefined || [base, newer].some((bag) => mentionsMask(memberOf(bag, key)))) {
      continue;
    }
    const one = { resourceType, key, before, after };
    setOwn(out, key, settleKey({ base, live: base }, newer, one, schema, 'newer', false));
  }
  return out;
}

/** `read` with what the write from `before` to `after` did not send of `key` as declared. */
export async function withUnsentAsDeclared(
  read: Bag,
  { resourceType, key, before, after }: MemberArgs
): Promise<Bag> {
  if (!hasOwnKey(read, key) || !changedMemberKeys(before, after).includes(key)) return read;
  const one = { resourceType, key, before, after };
  const schema = await scalarTypeTreeFor(resourceType);
  const base = alignMapKeys(resourceType, after ?? {}, read);
  return {
    ...base,
    [key]: settleKey({ base, live: base }, undefined, one, schema, 'declared', false),
  };
}
