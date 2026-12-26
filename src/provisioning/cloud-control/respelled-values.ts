/** Values AWS reads back in its own spelling: letter case, an ARN for a name, empty members. */
import { isDeepStrictEqual } from 'node:util';
import { calculateResourceDrift } from '../../analyzer/drift-calculator.js';
import type { KnownUpdateAttempts } from '../../deployment/prior-attempt-scope.js';
import type { UpdateContext } from '../../types/resource.js';
import { registryDriftUnorderedPaths } from '../registry-unordered-paths.js';
import { scalarTypeTreeFor } from '../schema-scalar-coerce.js';
import { namesAsRead } from './own-arn-spelling.js';
import { holdsStandIn } from './unapplied-update.js';

type Bag = Readonly<Record<string, unknown>>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  value === '' ||
  (Array.isArray(value) && value.length === 0) ||
  (isBag(value) && Object.keys(value).length === 0);

/** One word, as an enum value or a name is: a text whose case the user chose is not. */
const TOKEN = /^[A-Za-z][A-Za-z0-9_-]*$/;
const withLowerFirst = (key: string): string => key.charAt(0).toLowerCase() + key.slice(1);
const children = (nodes: readonly unknown[], key: string): unknown[] =>
  nodes.flatMap((node) => (isBag(node) && Object.hasOwn(node, key) ? [node[key]] : []));
const elements = (nodes: readonly unknown[]): unknown[] =>
  nodes.flatMap((node) => (Array.isArray(node) ? (node as unknown[]) : []));

/**
 * `live` in the spelling of `sent`; what is not a respelling of it stays as AWS shows it. So does
 * what one of `others`, the values this update did not send, spells there exactly as AWS does.
 */
function respell(live: unknown, sent: unknown, others: readonly unknown[] = []): unknown {
  if (typeof live === 'string' && typeof sent === 'string') {
    const same = TOKEN.test(sent) && live.toLowerCase() === sent.toLowerCase();
    return same && !others.includes(live) ? sent : live;
  }
  if (Array.isArray(live) && Array.isArray(sent)) {
    const open = [...(sent as unknown[])];
    const inside = elements(others);
    return live.map((entry: unknown) => {
      const at = open.findIndex((s) => isDeepStrictEqual(respell(entry, s, inside), s));
      return at === -1 ? entry : open.splice(at, 1)[0];
    });
  }
  if (!isBag(live) || !isBag(sent)) return live;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(live)) {
    const inside = children(others, key);
    const declared = Object.hasOwn(sent, key)
      ? key
      : Object.keys(sent).find(
          (name) => !Object.hasOwn(live, name) && withLowerFirst(name) === withLowerFirst(key)
        );
    if (declared !== undefined && (declared === key || inside.length === 0)) {
      const under = declared === key ? inside : children(others, declared);
      out[declared] = respell(value, sent[declared], under);
    } else if (!isEmpty(value) || inside.length > 0) out[key] = value;
  }
  return out;
}

/**
 * The names whose live value is the sent one in AWS's spelling. A name stays out when a value
 * another update sent reads the same way: the read cannot tell the two apart. Unless every attempt
 * is known (`attempts`), a name also stays out when AWS showed the same before this update (`before`).
 */
export async function respelledNames(
  resourceType: string,
  names: readonly string[],
  desired: Bag,
  live: Bag | undefined,
  context: UpdateContext | undefined,
  physicalId?: string,
  before?: Bag,
  attempts?: () => Promise<KnownUpdateAttempts | undefined>
): Promise<string[]> {
  const candidates = names.filter(
    (name) =>
      desired[name] !== undefined &&
      live?.[name] !== undefined &&
      !holdsStandIn(desired[name]) &&
      !holdsStandIn(live[name])
  );
  if (candidates.length === 0) return [];
  const sentScalarTypes = await scalarTypeTreeFor(resourceType);
  const unorderedPaths = [...registryDriftUnorderedPaths(resourceType)];
  const same = (name: string, value: unknown, shown: unknown): boolean =>
    calculateResourceDrift(
      { [name]: value },
      { [name]: shown },
      {
        unorderedPaths,
        resourceType,
        declaredProperties: { ...desired, [name]: value },
        ...(sentScalarTypes !== undefined && { sentScalarTypes }),
      }
    ).length === 0;
  const sentAs = (name: string, shown: unknown): unknown =>
    namesAsRead(physicalId, { [name]: desired[name] }, { Arn: live!['Arn'], [name]: shown })[name];
  /** A value another update sent, its ARN of what the sent value names spelled as the name. */
  const other = (name: string, side: unknown): unknown =>
    isDeepStrictEqual(sentAs(name, side), side) ? desired[name] : side;
  /** `undefined`: not without the values of every attempt. */
  const settled = (name: string, known?: readonly unknown[]): boolean | undefined => {
    if (same(name, desired[name], live![name])) return false;
    const shown = isDeepStrictEqual(sentAs(name, live![name]), live![name])
      ? desired[name]
      : live![name];
    const sides = [
      context?.unsettledRecordedValues?.[name],
      context?.unsettledForwardValues?.[name],
      ...(known ?? []),
    ].flatMap((side) => (side === undefined ? [] : [other(name, side)]));
    if (sides.some(holdsStandIn)) return false;
    const shows = (value: unknown, others: unknown[]): boolean =>
      same(name, value, respell(shown, value, others));
    if (sides.some((s) => !isDeepStrictEqual(s, desired[name]) && shows(s, []))) return false;
    if (same(name, desired[name], shown)) return true;
    const others = sides.filter((side) => !isDeepStrictEqual(side, desired[name]));
    if (!shows(desired[name], others)) return false;
    if (known !== undefined || context?.attemptsKnown?.has(name) === true) return true;
    const earlier = before?.[name];
    const moved =
      earlier !== undefined &&
      !holdsStandIn(earlier) &&
      !same(name, earlier, live![name]) &&
      shows(desired[name], [...others, earlier]);
    return moved ? true : undefined;
  };
  const verdicts = new Map(candidates.map((name) => [name, settled(name)]));
  if (attempts !== undefined && [...verdicts.values()].includes(undefined)) {
    const journaled = await attempts().catch(() => undefined);
    for (const [name, verdict] of verdicts) {
      if (verdict !== undefined || journaled === undefined) continue;
      if (journaled.unsettledBefore.has(name)) continue;
      const values = journaled.bags.map((bag) => bag[name]);
      verdicts.set(name, settled(name, values));
    }
  }
  return candidates.filter((name) => verdicts.get(name) === true);
}
