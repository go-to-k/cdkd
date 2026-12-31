/** Whether AWS shows a sent value under the spelling or the default the drift comparison folds. */
import { isDeepStrictEqual } from 'node:util';
import type { ResourceProvider } from '../types/resource.js';
import { inSentOrder } from './aws-own-order.js';
import type { EarlierSides } from './aws-filled-members.js';

const isBag = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every member below `value` with the values it has there, a list entry as `-`. */
function membersIn(value: unknown): Map<string, unknown[]> {
  const out = new Map<string, unknown[]>();
  const walk = (node: unknown, at: string): void => {
    if (Array.isArray(node)) for (const entry of node) walk(entry, `${at}/-`);
    if (!isBag(node)) return;
    for (const [key, child] of Object.entries(node)) {
      if (child === undefined) continue;
      const path = `${at}/${JSON.stringify(key)}`;
      out.set(path, [...(out.get(path) ?? []), child]);
      walk(child, path);
    }
  };
  walk(value, '');
  return out;
}

/**
 * The two sides as the drift comparison folds them, or nothing where the fold cannot say that AWS
 * took the write: it also makes an earlier value equal to the sent one, or it leaves out a member
 * the two sides hold differently.
 */
export function foldedAsDrift(
  provider: ResourceProvider,
  resourceType: string,
  name: string,
  sent: unknown,
  shown: unknown,
  sides: EarlierSides
): { sent: Record<string, unknown>; shown: Record<string, unknown> } | undefined {
  // A provider with its own rule for this question says which of its folds are proof.
  if (
    provider.canonicalizeUnsettledProperties !== undefined ||
    provider.canonicalizeDriftProperties === undefined ||
    sides.unsettled
  ) {
    return undefined;
  }
  const fold = (value: unknown): Record<string, unknown> =>
    provider.canonicalizeDriftProperties!(resourceType, { [name]: value });
  const [ownSent, ownShown] = [fold(sent), fold(shown)];
  if (ownSent[name] === undefined || ownShown[name] === undefined) return undefined;
  const earlier = [...sides.named, sides.before].filter((value) => value !== undefined);
  if (earlier.some((value) => isDeepStrictEqual(fold(value)[name], ownSent[name]))) {
    return undefined;
  }
  const [inSent, inShown] = [membersIn(sent), membersIn(shown)];
  const [leftSent, leftShown] = [membersIn(ownSent[name]), membersIn(ownShown[name])];
  const inNamed = sides.named.map(membersIn);
  // A block is compared by the members sent, so one an earlier value named must not be left over.
  const foldedNamed = sides.named.map((value) =>
    membersIn(value === undefined ? undefined : fold(value)[name])
  );
  const isLeftOver = (path: string): boolean =>
    !leftSent.has(path) && foldedNamed.some((members) => members.has(path));
  if ([...leftShown.keys()].some(isLeftOver)) return undefined;
  const decides = (path: string): boolean =>
    !isDeepStrictEqual(inSent.get(path), inShown.get(path)) &&
    (inSent.has(path) || inNamed.some((members) => members.has(path)));
  const lost = [
    ...[...inSent.keys()].filter((path) => !leftSent.has(path)),
    ...[...inShown.keys()].filter((path) => !leftShown.has(path)),
  ];
  return lost.some(decides) ? undefined : { sent: ownSent, shown: ownShown };
}

/** `shown` in the order sent, unless an earlier value AWS may hold is not known. */
export function inOwnOrder(
  resourceType: string,
  name: string,
  sent: unknown,
  shown: unknown,
  sides: EarlierSides
): unknown {
  // With no earlier value named, nothing says the write changed more than the order.
  if (sides.unsettled || !sides.beforeRead || sides.named.length === 0) return shown;
  const earlier = [...sides.named, sides.before];
  return inSentOrder({ resourceType, name, sent, shown, earlier });
}
