/**
 * Many APIs keep a value a request omits, so a setting only the failed deploy declared can outlive
 * the revert. These find such paths, and the value cdkd read there before that deploy.
 */
import {
  canonicalizeIdArraysDeep,
  canonicalizeUnorderedArraysAtPaths,
  orderSignificantIdArrayPaths,
} from '../../analyzer/drift-normalize.js';
import { isCapturedEmpty, siblingWrittenKeys } from '../../provisioning/cc-unset-at-capture.js';
import { SIBLING_WRITE_PAIRS } from '../../provisioning/sibling-owned-members/pairs.js';
import { EC2_AUTO_SCALING_WRITERS } from '../../provisioning/sibling-owned-members/scaling-owned.js';
import { isRedactedRecordedValue } from '../../provisioning/redacted-delete-address.js';
import { withoutRepicked } from '../../provisioning/repicked-members.js';
import { defineOwnKey, ownValue } from '../../utils/own-keys.js';
import {
  valueMentionsDynamicReference,
  mentionsMask,
} from '../secret-redaction/recorded-secrecy.js';
import { keyOrderFreeJson } from '../deploy-value-equality.js';

type Bag = Record<string, unknown>;

/** A list entry is the one whose `key` member is `id`. */
type Step = string | { readonly key: string; readonly id: string };

export interface ForwardLeftover {
  readonly path: readonly Step[];
  /** What cdkd read there before the failed deploy; absent where it held nothing. */
  readonly earlier?: unknown;
  readonly live: unknown;
  /**
   * Whether `earlier` can be sent: a value, not a masked or unresolved one, over a live value that
   * is exactly what the failed deploy sent.
   */
  readonly sendable: boolean;
  /** Whether `live` is a secret, which a drift report must never compare or show. */
  readonly secret: boolean;
  /** The outermost block around it that the restored template lacks, as AWS holds it. */
  readonly block?: Block | undefined;
  /** The settings inside `path`, for a template that declares a part of it. */
  readonly parts?: readonly ForwardLeftover[] | undefined;
  /** Drift reported it before the rollback too, so there is nothing to tell. */
  readonly known?: true | undefined;
  /** AWS holds neither the earlier value nor the failed deploy's: the revert itself moved it. */
  readonly reset?: true | undefined;
}

interface Block {
  readonly path: readonly Step[];
  readonly live: Bag;
  readonly earlier: Bag;
  /** Whether the failed deploy put a secret anywhere in it. */
  readonly secret: boolean;
}

export interface LeftoverBags {
  readonly resourceType: string;
  /** The template the revert restored, resolved. */
  readonly desired: Bag | undefined;
  /** What the failed deploy declared, in each form cdkd holds it. */
  readonly forward: readonly (Bag | undefined)[];
  /** The current record's snapshot. `--accept` can have written it, so it never proves a write. */
  readonly forwardRead: Bag | undefined;
  readonly earlier: Bag | undefined;
  readonly live: Bag;
  /** Whether a value holds a secret this run resolved. */
  readonly isSecret?: ((value: unknown) => boolean) | undefined;
  /** Top-level keys another resource of the stack writes. */
  readonly written?: ReadonlySet<string> | undefined;
  /** Lists of this type AWS answers in any order. */
  readonly unorderedPaths?: readonly string[] | undefined;
  /** Top-level keys the read never answers. */
  readonly unread?: ReadonlySet<string> | undefined;
  /** Another route read `earlier`, and can spell or answer the same settings otherwise. */
  readonly otherRoute?: boolean | undefined;
}

/** `scalingOwnedPaths` tells which resource each of these scales. */
const SCALING_WRITERS: ReadonlySet<string> = new Set([
  'AWS::ApplicationAutoScaling::ScalableTarget',
  ...EC2_AUTO_SCALING_WRITERS.map(({ child: writer }) => writer),
]);

const IDENTITY_KEYS = ['Id', 'Key', 'Name', 'IndexName', 'PathPattern'] as const;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const memberOf = (node: unknown, key: string): unknown =>
  isBag(node) ? ownValue(node, key) : undefined;

const sameTyped = (a: unknown, b: unknown): boolean => keyOrderFreeJson(a) === keyOrderFreeJson(b);

const same = (a: unknown, b: unknown): boolean =>
  sameTyped(a, b) ||
  (!isObject(a) && !isObject(b) && a != null && b != null && String(a) === String(b));

const isObject = (value: unknown): boolean => typeof value === 'object' && value !== null;

/**
 * Whether `live` holds what `sent` set. AWS may add members of its own and reorder a list, unless
 * `exact`: then any difference may be someone's later change. A list can be the app's own data, such
 * as an event pattern, so with `typed` a number, boolean or block in one
 * is not its text.
 */
function holdsSent(
  live: unknown,
  sent: unknown,
  exact: boolean,
  typed = exact,
  inList = false
): boolean {
  if (isBag(sent) && isBag(live)) {
    const keys = Object.keys(sent);
    return (
      keys.length > 0 &&
      (!exact || Object.keys(live).length === keys.length) &&
      keys.every((key) => holdsSent(ownValue(live, key), sent[key], exact, typed, inList))
    );
  }
  if (Array.isArray(sent) && Array.isArray(live)) {
    if (sent.length === 0 || sent.length !== live.length) return false;
    if (exact) return sent.every((item, i) => holdsSent(live[i], item, true, typed, true));
    const left: unknown[] = [...(live as unknown[])];
    return sent.every((item) => {
      const at = left.findIndex((held) => holdsSent(held, item, false, typed, true));
      if (at !== -1) left.splice(at, 1);
      return at !== -1;
    });
  }
  // A document the template spells as JSON text can be read back parsed.
  const parses = !exact && !(typed && inList);
  const read = parses && isObject(sent) ? parsedDocument(live) : undefined;
  if (read !== undefined) return holdsSent(read, sent, false, typed, inList);
  const parsed = parses && isObject(live) ? parsedDocument(sent) : undefined;
  if (parsed === undefined)
    return sent !== undefined && (typed && inList ? sameTyped : same)(live, sent);
  // `[{}]` is how a template clears an SSM parameter's policies.
  return keyOrderFreeJson(parsed) === '[{}]'
    ? isCapturedEmpty(live)
    : holdsSent(live, parsed, false, typed, inList);
}

/** The same setting, in any order: neither holds a member the other lacks. */
export const holdSame = (a: unknown, b: unknown): boolean =>
  holdsSent(a, b, false, true) && holdsSent(b, a, false, true);

function parsedDocument(text: unknown): unknown {
  if (typeof text !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function entryOf(list: unknown, key: string, id: string): Bag | undefined {
  if (!Array.isArray(list)) return undefined;
  const found = list.filter((item) => memberOf(item, key) === id);
  return found.length === 1 ? (found[0] as Bag) : undefined;
}

/** A list of `{ Key, Value }` with no key twice (load balancer attributes), by key. */
function attributesOf(list: unknown): Map<string, unknown> | undefined {
  if (!Array.isArray(list)) return undefined;
  const byKey = new Map<string, unknown>();
  for (const entry of list as unknown[]) {
    const key = memberOf(entry, 'Key');
    if (typeof key !== 'string' || byKey.has(key)) return undefined;
    if (!isBag(entry) || Object.keys(entry).length !== 2 || !Object.hasOwn(entry, 'Value'))
      return undefined;
    byKey.set(key, entry['Value']);
  }
  return byKey;
}

/** The member that names each entry of every list, when one does. */
function identityKeyOf(...lists: unknown[]): string | undefined {
  const entries = lists.flatMap((list) => (Array.isArray(list) ? (list as unknown[]) : []));
  if (entries.length === 0) return undefined;
  return IDENTITY_KEYS.find((key) =>
    entries.every((entry) => typeof memberOf(entry, key) === 'string')
  );
}

interface Node {
  otherRoute: boolean;
  desired: unknown;
  forward: unknown[];
  forwardRead: unknown;
  earlier: unknown;
  live: unknown;
}

const namesSecret = (sent: unknown): boolean =>
  valueMentionsDynamicReference(sent) || mentionsMask(sent);

const child = (node: Node, get: (value: unknown) => unknown): Node => ({
  otherRoute: node.otherRoute,
  desired: get(node.desired),
  forward: node.forward.map(get),
  forwardRead: get(node.forwardRead),
  earlier: get(node.earlier),
  live: get(node.live),
});

function walk(node: Node, path: readonly Step[], out: ForwardLeftover[], block?: Block): void {
  const { desired, forward, forwardRead, earlier, live } = node;
  if (desired === undefined) {
    if (forward.every((sent) => sent === undefined)) return;
    // Where AWS held nothing, another writer can have filled it since.
    const held = !isCapturedEmpty(earlier) && !node.otherRoute;
    // One report for a block that was cleared: its members alone would record only a part of it.
    // The revert clears it even where the failed deploy declared what AWS held.
    if (isCapturedEmpty(live)) {
      if (held) {
        const cleared = forward.some(
          (sent) => sent !== undefined && (isCapturedEmpty(sent) || holdsSent(live, sent, false))
        );
        const secret = namesSecret(earlier);
        out.push({
          path,
          live,
          earlier,
          sendable: false,
          secret,
          ...(!cleared && { reset: true }),
        });
      }
      return;
    }
    if (Array.isArray(earlier) && identityKeyOf(...forward, earlier, live) === 'Key') {
      descend(node, path, out, block);
      return;
    }
    if (isBag(live) && isBag(earlier) && forward.some(isBag)) {
      descend(node, path, out, block ?? { path, live, earlier, secret: forward.some(namesSecret) });
      return;
    }
    const exact = forward.some((sent) => holdsSent(live, sent, true));
    // AWS can answer the same list in another order, and a masked value cannot be compared.
    const kept =
      exact ||
      forward.some((sent) => holdsSent(live, sent, false)) ||
      (forwardRead !== undefined && same(live, forwardRead));
    // The revert can reset even a value the failed deploy declared as AWS held it.
    const reset = !kept && held && !holdSame(live, earlier) && !namesSecret(earlier);
    // Another order is AWS's own, unless it is the one that deploy sent.
    const inSentOrder = (value: unknown): boolean =>
      Array.isArray(value) && forward.some((sent) => holdsSent(value, sent, true, false));
    const back = holdSame(live, earlier) && (!inSentOrder(live) || inSentOrder(earlier));
    if (
      !(kept || reset) ||
      back ||
      same(live, earlier) ||
      (isCapturedEmpty(live) && isCapturedEmpty(earlier))
    )
      return;
    out.push({
      path,
      live,
      ...(earlier !== undefined && { earlier }),
      sendable:
        exact &&
        block?.secret !== true &&
        !isCapturedEmpty(earlier) &&
        ![earlier, block?.live, block?.earlier].some(
          (v) => isRedactedRecordedValue(v) || mentionsMask(v)
        ),
      secret: forward.some(namesSecret),
      ...(reset && { reset }),
      ...(block !== undefined && { block }),
    });
    return;
  }
  descend(node, path, out, block);
}

function descend(node: Node, path: readonly Step[], out: ForwardLeftover[], block?: Block): void {
  const { desired, forward, earlier, live } = node;
  if (forward.some(isBag)) {
    const keys = new Set(forward.flatMap((sent) => (isBag(sent) ? Object.keys(sent) : [])));
    for (const key of keys)
      walk(
        child(node, (value) => memberOf(value, key)),
        [...path, key],
        out,
        block
      );
    if (block !== undefined) resetMembers(node, keys, path, out);
    return;
  }
  if (!forward.some(Array.isArray) || !Array.isArray(live) || !Array.isArray(earlier)) return;
  const key = identityKeyOf(desired, ...forward, earlier, live);
  if (key === undefined) return;
  const ids = new Set(
    forward.flatMap((sent) =>
      Array.isArray(sent) ? sent.map((entry) => memberOf(entry, key) as string) : []
    )
  );
  for (const id of ids) {
    const entry = child(node, (list) => entryOf(list, key, id));
    // An attribute AWS always answers (`LoadBalancerAttributes`) is put back by its members.
    if (entry.desired === undefined && key === 'Key' && entry.earlier !== undefined) {
      entry.desired = { [key]: id };
    }
    walk(entry, [...path, { key, id }], out, block);
  }
}

/** An API that replaces a block resets the members the failed deploy left out of it. */
function resetMembers(
  { earlier, live, otherRoute }: Node,
  sent: ReadonlySet<string>,
  path: readonly Step[],
  out: ForwardLeftover[]
): void {
  for (const [key, was] of Object.entries(isBag(earlier) ? earlier : {})) {
    const now = memberOf(live, key);
    if (otherRoute && now === undefined) continue;
    if (
      sent.has(key) ||
      same(now, was) ||
      holdSame(now, was) ||
      isCapturedEmpty(was) ||
      namesSecret(was)
    )
      continue;
    // It can also be someone's change, so it is only reported.
    out.push({
      ...{ path: [...path, key], live: now, earlier: was },
      ...{ sendable: false, secret: false, reset: true },
    });
  }
}

/**
 * Settings neither template declares that AWS held alike before and after the undone deploy, and
 * no longer does: neither it nor its revert moved them, so a report of them must stay.
 */
export function changedBefore(bags: LeftoverBags): ForwardLeftover[] {
  const out: ForwardLeftover[] = [];
  const visit = (node: Node, path: readonly Step[]): void => {
    const { desired, forward, forwardRead, earlier, live } = node;
    if ([desired, ...forward].every((sent) => sent === undefined)) {
      if (live === undefined) return;
      if (!same(earlier, forwardRead) || same(live, earlier)) return;
      if (isCapturedEmpty(live) && isCapturedEmpty(earlier)) return;
      if (bags.isSecret?.(live) === true || mentionsMask(earlier)) return;
      out.push({ path, live, earlier, sendable: false, secret: false, known: true });
      return;
    }
    const [was, now] = [attributesOf(earlier), attributesOf(live)];
    // Attributes AWS always answers. In another list, an entry can come with the reverted change.
    if (was && now && attributesOf(forwardRead)) {
      for (const id of new Set([...was.keys(), ...now.keys()])) {
        const entry = [...path, { key: 'Key', id }];
        visit(
          child(node, (list) => attributesOf(list)?.get(id)),
          was.has(id) ? [...entry, 'Value'] : entry
        );
      }
      return;
    }
    if (!isBag(earlier) || !isBag(forwardRead) || !isBag(live)) return;
    for (const key of new Set([...Object.keys(earlier), ...Object.keys(live)])) {
      if (path.length === 0 && (isTags(key, [earlier, live]) || skips(bags, key))) continue;
      visit(
        child(node, (value) => memberOf(value, key)),
        [...path, key]
      );
    }
  };
  const { desired = {}, earlier, live, forwardRead } = bags;
  if (forwardRead !== undefined && bags.otherRoute !== true) {
    visit(
      {
        otherRoute: false,
        desired,
        forward: [...bags.forward],
        forwardRead,
        earlier,
        live,
      },
      []
    );
  }
  return out;
}

/** Whether a read could find anything to report: the failed deploy's value there, or none. */
export const canLeaveBehind = (bags: Omit<LeftoverBags, 'live'>): boolean =>
  [{}, ...bags.forward.map((sent) => ({ ...bags.earlier, ...sent }))].some(
    (live) => forwardLeftovers({ ...bags, live }).length > 0
  );

/** What the failed deploy could have left, for a revert whose read failed. */
export function possibleLeftovers(bags: Omit<LeftoverBags, 'live'>): ForwardLeftover[] {
  const all = bags.forward.flatMap((sent) =>
    forwardLeftovers({ ...bags, live: { ...bags.earlier, ...sent } })
  );
  // A later read may lack the block around a member, so each is named by what the template lacks.
  const whole = all.map((part): ForwardLeftover => {
    const { path, live, earlier, secret } = part;
    const depth = path.findIndex(
      (_step, i) => valueAt(bags.desired ?? {}, path.slice(0, i + 1)) === undefined
    );
    const top = depth === -1 ? path : path.slice(0, depth + 1);
    const was = depth === -1 ? earlier : valueAt(bags.earlier ?? {}, top);
    return {
      path: top,
      live,
      sendable: false,
      secret: secret || namesSecret(was),
      parts: [{ ...part, sendable: false }],
      ...(was !== undefined && { earlier: was }),
    };
  });
  const byName = new Map<string, ForwardLeftover>();
  for (const left of whole) {
    const name = leftoverName(left);
    const before = byName.get(name);
    byName.set(name, {
      ...left,
      secret: left.secret || before?.secret === true,
      parts: [...(before?.parts ?? []), ...(left.parts ?? [])],
    });
  }
  return [...byName.values()];
}

const skips = ({ written, unread }: Omit<LeftoverBags, 'live'>, key: string): boolean =>
  written?.has(key) === true || unread?.has(key) === true;

/** Tags have their own rule. A flag such as `EnableECSManagedTags` is no tag list. */
const isTags = (key: string, bags: readonly Bag[]): boolean =>
  /(?:Tags|TagList)$/.test(key) && bags.some((bag) => isObject(ownValue(bag, key)));

/** `Port` and `DBPort`. Equal scalars alone can be a coincidence. */
const sharesName = (a: string, b: string): boolean => a.endsWith(b) || b.endsWith(a);

/** Each path only the failed deploy declared where AWS still holds what that deploy set. */
export function forwardLeftovers(bags: LeftoverBags): ForwardLeftover[] {
  const { desired, earlier, live, forwardRead } = bags;
  if (earlier === undefined || desired === undefined) return [];
  const forward = bags.forward
    .filter((bag) => bag !== undefined)
    .map((bag) => withoutRepicked(bags.resourceType, bag, desired));
  if (forward.length === 0) return [];
  const out: ForwardLeftover[] = [];
  for (const key of new Set(forward.flatMap((bag) => Object.keys(bag)))) {
    if (isTags(key, forward) || skips(bags, key)) continue;
    const root: Node = {
      otherRoute: bags.otherRoute === true,
      desired,
      forward,
      forwardRead,
      earlier,
      live,
    };
    walk(
      child(root, (value) => memberOf(value, key)),
      [key],
      out
    );
  }
  // AWS can answer one value under two names (an ECS service's `PlacementStrategy`).
  for (const left of [...out]) {
    if (left.path.length !== 1 || left.live === undefined) continue;
    for (const key of Object.keys(live)) {
      if ([desired, ...forward].some((bag) => ownValue(bag, key) !== undefined)) continue;
      if (!isObject(left.live) && !sharesName(key, left.path[0] as string)) continue;
      if (!same(live[key], left.live) || !same(ownValue(earlier, key), left.earlier)) continue;
      out.push({ ...left, path: [key], sendable: false });
    }
  }
  return bags.isSecret === undefined
    ? out
    : out.map((left) => ({
        ...left,
        secret: left.secret || bags.isSecret!([left.live, left.block?.live]),
      }));
}

const valueAt = (bag: Bag, path: readonly Step[]): unknown =>
  path.reduce<unknown>(
    (node, step) =>
      typeof step === 'string' ? memberOf(node, step) : entryOf(node, step.key, step.id),
    bag
  );

/**
 * Whether the provider's drift comparison spells `live` and the earlier value alike, as for an unset
 * attribute read back as its default. A member it strips proves nothing.
 */
export function isEarlierSpelling(
  live: Bag,
  leftover: ForwardLeftover,
  canonicalize: ((bag: Bag) => Bag) | undefined
): boolean {
  if (canonicalize === undefined || leftover.earlier === undefined) return false;
  const [now, was] = [live, withLeftovers(live, [leftover], 'earlier')].map((bag) =>
    valueAt(canonicalize(structuredClone(bag)), leftover.path)
  );
  return now !== undefined && !isObject(now) && same(now, was);
}

/** Whether `live` still holds what the read before a second update showed at `leftover`. */
export const isUnmoved = (live: Bag, { path, live: before }: ForwardLeftover): boolean =>
  same(valueAt(live, path), before);

/** Whether `live` holds the earlier value of `leftover`, which proves it was put back. */
export function isPutBack(live: Bag, { path, earlier }: ForwardLeftover): boolean {
  const held = valueAt(live, path);
  return held !== undefined && same(held, earlier);
}

/** Those of `carried`, from the revert of a newer deploy, that this one leaves too. */
export function stillLeft(
  carried: readonly ForwardLeftover[],
  bags: LeftoverBags,
  own: readonly ForwardLeftover[]
): ForwardLeftover[] {
  const named = new Set(own.map(leftoverName));
  const isDeclared = ({ path }: ForwardLeftover): boolean =>
    bags.desired !== undefined && valueAt(bags.desired, path) !== undefined;
  return carried
    .flatMap((left) => (isDeclared(left) ? (left.parts ?? []) : left))
    .filter((left) => !named.has(leftoverName(left)) && !isPutBack(bags.live, left))
    .filter((left) => !isDeclared(left))
    .map(({ block: _sent, ...left }) => ({
      ...left,
      live: valueAt(bags.live, left.path),
      sendable: false,
      secret: left.secret || namesSecret(left.earlier),
      known: true as const,
    }));
}

/** Whether a deploy that sent `bag` can have moved it: a block it named can have been replaced. */
export const isSetBy = (bag: Bag, { path, block }: ForwardLeftover): boolean =>
  valueAt(bag, block?.path ?? path) !== undefined;

/** `bag` with `value` at `path`; `undefined` removes it. Entries and blocks on the way are added. */
function withValueAt(bag: unknown, [step, ...rest]: readonly Step[], value: unknown): unknown {
  if (step === undefined) return value;
  if (typeof step === 'string') {
    const next = withValueAt(memberOf(bag, step), rest, value);
    const out: Bag = isBag(bag) ? { ...bag } : {};
    if (next === undefined) delete out[step];
    else defineOwnKey(out, step, next);
    return out;
  }
  const list: unknown[] = Array.isArray(bag) ? bag : [];
  const held = entryOf(list, step.key, step.id);
  const next = withValueAt(held ?? { [step.key]: step.id }, rest, value);
  if (next === undefined) return list.filter((item) => item !== held);
  return held === undefined ? [...list, next] : list.map((item) => (item === held ? next : item));
}

const pairsAt = (resourceType: string, key: string) =>
  SIBLING_WRITE_PAIRS.filter(
    (pair) =>
      pair.verdict !== 'none' &&
      pair.parent === resourceType &&
      pair.key.split('/').some((part) => part.trim().split(/[.[]/, 1)[0] === key)
  );

/** Whether a resource of `types`, those in the stack, can write `key`. A scaler names its target. */
export function isWrittenBySibling(
  resourceType: string,
  key: string,
  types: ReadonlySet<string>
): boolean {
  if (siblingWrittenKeys().get(resourceType)?.has(key) !== true) return false;
  return pairsAt(resourceType, key).some(({ child: writer }) =>
    [...types]
      .filter((type) => !SCALING_WRITERS.has(type))
      .some((type) => writer === type || writer.startsWith(`${type} (`))
  );
}

/**
 * The ones a second update can put back. It must never replace the resource, or undo what a
 * resource outside the stack may have written.
 */
export function sendableLeftovers(
  resourceType: string,
  leftovers: readonly ForwardLeftover[],
  createOnly: ReadonlyArray<readonly string[]>
): ForwardLeftover[] {
  return leftovers.filter(({ path, sendable, secret }) => {
    const names = path.filter((step) => typeof step === 'string');
    const fixed = createOnly.some((fixedPath) => {
      const own = fixedPath.filter((segment) => segment !== '*');
      const shared = Math.min(own.length, names.length);
      return own.slice(0, shared).every((segment, i) => segment === names[i]);
    });
    // A reference resolved again can name a rotated value, so it does not prove what was sent.
    return sendable && !secret && !fixed && pairsAt(resourceType, path[0] as string).length === 0;
  });
}

export function withLeftovers(
  bag: Bag,
  leftovers: readonly ForwardLeftover[],
  side: 'earlier' | 'live'
): Bag {
  return leftovers.reduce<Bag>(
    (out, leftover) => withValueAt(out, leftover.path, structuredClone(leftover[side])) as Bag,
    bag
  );
}

/**
 * The bags of the update that puts `leftovers` back. A block goes as AWS holds it but for them:
 * an API that replaces a block would reset the members a request leaves out. A request to act
 * (`ForceNewDeployment`) was answered by the revert, so it is not repeated.
 */
export function putBackBags(
  template: Bag,
  leftovers: readonly ForwardLeftover[]
): { desired: Bag; previous: Bag } {
  const { ForceNewDeployment: _done, ...settings } = template;
  const base = leftovers.reduce<Bag>(
    (out, { block }) =>
      block === undefined
        ? out
        : (withValueAt(out, block.path, structuredClone(block.live)) as Bag),
    settings
  );
  return {
    desired: withLeftovers(base, leftovers, 'earlier'),
    previous: withLeftovers(base, leftovers, 'live'),
  };
}

/** A key's value with every list whose order drift ignores in one order. */
function orderFolder({ resourceType, unorderedPaths = [] }: LeftoverBags) {
  const significant = orderSignificantIdArrayPaths(resourceType);
  return (key: string, value: unknown): unknown =>
    memberOf(
      canonicalizeUnorderedArraysAtPaths(
        canonicalizeIdArraysDeep({ [key]: value }, significant),
        unorderedPaths
      ),
      key
    );
}

/** Whether the read shows a declared key, whatever is left over, at neither value cdkd knows. */
export function changedOutside(bags: LeftoverBags, leftovers: readonly ForwardLeftover[]): boolean {
  const { desired = {}, earlier, live, written } = bags;
  const ordered = orderFolder(bags);
  const own = leftovers.filter(({ known }) => known !== true);
  const settled = withLeftovers(live, own, 'earlier');
  return Object.keys(desired).some((key) => {
    const now = ownValue(settled, key);
    if (written?.has(key) === true && !same(now, desired[key])) return true;
    const was = ordered(key, memberOf(earlier, key));
    const [held, sent] = [ordered(key, now), ordered(key, desired[key])];
    // The update sends it. AWS can spell it otherwise, but a change made and accepted outside
    // cdkd, or a scaler, looks the same.
    if (
      !isHeld(held, sent) &&
      !isSpelling(key, held, sent) &&
      !(now === undefined && was === undefined)
    )
      return true;
    return was !== undefined && isMoved(held, was, sent);
  });
}

/** Declared keys that held their earlier value until the update that put a setting back. */
export function movedByPutBack(
  bags: LeftoverBags,
  after: Bag,
  leftovers: readonly ForwardLeftover[]
): ForwardLeftover[] {
  const { desired = {}, earlier, live, isSecret } = bags;
  const ordered = orderFolder(bags);
  return Object.keys(desired).flatMap((key) => {
    const [was, now] = [memberOf(earlier, key), ownValue(after, key)];
    const isEarlier = (value: unknown): boolean => same(ordered(key, value), ordered(key, was));
    if (isCapturedEmpty(was) || !isEarlier(ownValue(live, key)) || isEarlier(now)) return [];
    if (leftovers.some(({ path }) => path[0] === key)) return [];
    const secret = namesSecret(was) || isSecret?.([was, now, desired[key]]) === true;
    return [
      { path: [key], live: now, earlier: was, sendable: false, secret, known: true as const },
    ];
  });
}

/** A property AWS answers as an ARN for its name, or as the full version for its start. */
function isSpelling(key: string, now: unknown, sent: unknown): boolean {
  if (typeof now !== 'string' || typeof sent !== 'string' || sent === '') return false;
  if (now.startsWith('arn:')) return now.endsWith(`/${sent}`) || now.endsWith(`:${sent}`);
  return key.endsWith('Version') && /^\d+(?:\.\d+)*$/.test(sent) && now.startsWith(`${sent}.`);
}

/**
 * Whether `now` holds every value `sent` declares. AWS may add members to a block, not entries to
 * a list: a value read otherwise can be a change someone made, and the update would undo it.
 */
function isHeld(now: unknown, sent: unknown, inList = false): boolean {
  if ((inList ? sameTyped : same)(now, sent)) return true;
  if (isCapturedEmpty(now) && isCapturedEmpty(sent)) return true;
  const [held, declared] = [attributesOf(now), attributesOf(sent)];
  if (held && declared) return [...declared].every(([key, value]) => isHeld(held.get(key), value));
  if (Array.isArray(now)) {
    const list: unknown[] = Array.isArray(sent) ? sent : [sent];
    return now.length === list.length && list.every((item, i) => isHeld(now[i], item, true));
  }
  if (!isBag(now)) return false;
  const bag = isBag(sent) || inList ? sent : parsedDocument(sent);
  return (
    isBag(bag) && Object.keys(bag).every((key) => isHeld(ownValue(now, key), bag[key], inList))
  );
}

/** Judged member by member: a block can hold one at its earlier value and one at the sent value. */
function isMoved(now: unknown, was: unknown, sent: unknown): boolean {
  if (same(now, was) || same(now, sent)) return false;
  const [held, before, declared] = [now, was, sent].map(attributesOf);
  if (held && before && declared) {
    return [...new Set([...held.keys(), ...before.keys()])].some((id) =>
      isMoved(held.get(id), before.get(id), declared.get(id))
    );
  }
  if (!isBag(now) || !isBag(was) || !isBag(sent)) return true;
  return [...new Set([now, was].flatMap((bag) => Object.keys(bag)))].some((key) =>
    isMoved(ownValue(now, key), ownValue(was, key), ownValue(sent, key))
  );
}

/** Names the setting, never its value. */
export function leftoverName({ path }: ForwardLeftover): string {
  const last = path.at(-1);
  // `Attributes[Key=x].Value` is the setting `x`.
  const steps = last === 'Value' ? path.slice(0, -1) : path;
  return steps
    .map((step) => (typeof step === 'string' ? `.${step}` : `[${step.id}]`))
    .join('')
    .replace(/^\./, '');
}
