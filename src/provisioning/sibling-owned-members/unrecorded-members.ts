import {
  SPECS_BY_PARENT,
  type RedactedSiblingSpec,
  declaredMatches,
  matchMember,
  memberBag,
  sidOf,
  statementsOf,
  withStatements,
} from './redacted-siblings.js';
import { getAt, textOf, withAt } from './rows.js';

type Bag = Record<string, unknown>;

/**
 * The live members the parent declares that its snapshot does not hold: a separate record may have
 * owned the member then, so nothing says what AWS held for this one. Not compared, not reverted.
 */
function unrecordedIn(
  spec: RedactedSiblingSpec,
  path: string[],
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): unknown[] {
  if (spec.statementId !== undefined) {
    const idOf = (s: unknown): unknown => sidOf(s) ?? textOf(s);
    const idsIn = (bag: Bag | undefined): Set<unknown> =>
      new Set(statementsOf(getAt(bag, path))?.statements.map(idOf));
    const [own, recorded] = [idsIn(properties), idsIn(baseline)];
    if (statementsOf(getAt(baseline, path)) === undefined) return [];
    return (statementsOf(getAt(aws, path))?.statements ?? []).filter(
      (s) => own.has(idOf(s)) && !recorded.has(idOf(s))
    );
  }
  const [recorded, live] = [getAt(baseline, path), getAt(aws, path)];
  if (spec.fields === undefined || !Array.isArray(recorded) || !Array.isArray(live)) return [];
  return live.filter((member) => {
    const bag = memberBag(spec, member);
    if (bag === undefined || !declaredMatches({ spec, path }, properties, bag).includes('yes')) {
      return false;
    }
    return !recorded.some((entry) => {
      const source = memberBag(spec, entry);
      return source !== undefined && matchMember(spec, source, undefined, bag) !== 'no';
    });
  });
}

function unrecorded(
  resourceType: string,
  ...bags: [baseline: Bag, aws: Bag, properties: Bag | undefined]
): Array<{ spec: RedactedSiblingSpec; path: string[]; members: unknown[] }> {
  const byKey = new Map((SPECS_BY_PARENT.get(resourceType) ?? []).map((s) => [s.key, s]));
  return [...byKey.values()].flatMap((spec) => {
    const path = spec.key.split('.');
    const members = unrecordedIn(spec, path, ...bags);
    return members.length === 0 ? [] : [{ spec, path, members }];
  });
}

/** `aws` without those members, and the keys that hold one, for the run to name. */
export function withoutUnrecordedMembers(
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): { aws: Bag; keys: string[] } {
  const found = unrecorded(resourceType, baseline, aws, properties);
  let out = aws;
  for (const { spec, path, members } of found) {
    const value = getAt(aws, path);
    const keep = (m: unknown): boolean => !members.includes(m);
    // A policy given as text is parsed anew, so its statements are told apart by their text.
    const texts = new Set(members.map((m) => textOf(m)));
    out = withAt(
      out,
      path,
      spec.statementId === undefined
        ? (value as unknown[]).filter(keep)
        : withStatements(value, (s) => !texts.has(textOf(s)))
    );
  }
  return { aws: out, keys: found.map(({ spec }) => spec.key) };
}

/** What a revert sends, with each of those members as AWS holds it. */
export function withUnrecordedMembers(
  resourceType: string,
  desired: Bag,
  aws: Bag,
  properties: Bag | undefined
): Bag {
  let out = desired;
  for (const { spec, path, members } of unrecorded(resourceType, desired, aws, properties)) {
    const value = getAt(out, path);
    if (spec.statementId === undefined) {
      out = withAt(out, path, [...(value as unknown[]), ...members]);
      continue;
    }
    const { policy, statements } = statementsOf(value)!;
    out = withAt(out, path, { ...policy, Statement: [...statements, ...members] });
  }
  return out;
}
