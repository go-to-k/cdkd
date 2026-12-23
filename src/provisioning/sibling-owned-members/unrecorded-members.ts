import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import {
  type DeclaredVerdict,
  bagsOf,
  memberVerdict,
  namedBy,
  statementVerdict,
  withOmittedDefaults,
} from './declared-values.js';
import {
  SPECS_BY_PARENT,
  type RedactedSiblingSpec,
  matchMember,
  memberBag,
  sidOf,
  statementsOf,
  withStatements,
} from './redacted-siblings.js';
import { getAt, textOf, withAt } from './rows.js';
import type { UnexplainedKey } from './unexplained-members.js';

type Bag = Record<string, unknown>;

/** How a live member compares with the declaration; undefined for one that is not unrecorded. */
type Judge = (member: unknown) => { verdict: DeclaredVerdict; declared: unknown } | undefined;

interface JudgedKey {
  spec: RedactedSiblingSpec;
  path: string[];
  live: unknown[];
  judge: Judge;
}

function statementJudge(recorded: unknown[], declared: unknown[]): Judge {
  const names = (a: unknown, b: unknown): boolean => {
    const [x, y] = [sidOf(a), sidOf(b)];
    return x === undefined && y === undefined ? statementVerdict(a, b) === 'equal' : x === y;
  };
  return (live) => {
    if (recorded.some((s) => names(s, live))) return undefined;
    const own = declared.filter((s) => names(s, live));
    if (own.length === 0) return undefined;
    return worst(own.map((s) => ({ verdict: statementVerdict(s, live), declared: s })));
  };
}

function memberJudge(spec: RedactedSiblingSpec, recordedList: unknown, declared: Bag[]): Judge {
  const recorded = bagsOf(spec, recordedList);
  const isRecorded = (bag: Bag): boolean =>
    recorded.some((entry) => matchMember(spec, entry, undefined, bag) !== 'no');
  return (member) => {
    const live = memberBag(spec, member);
    if (live === undefined || isRecorded(live)) return undefined;
    const own = namedBy(spec, declared, live);
    if (own.length > 0) {
      const asListed = (bag: Bag): unknown =>
        spec.scalarMembers ? bag[spec.fields![0]!.name] : withOmittedDefaults(spec, bag);
      return worst(
        own.map((e) => ({ verdict: memberVerdict(spec, e, live), declared: asListed(e) }))
      );
    }
    const hidden = declared.find(
      (entry) =>
        isRedactedRecordedValue(entry) &&
        matchMember(spec, entry, undefined, live) === 'maybe' &&
        !recorded.some((r) => matchMember(spec, entry, undefined, r) !== 'no')
    );
    return hidden && { verdict: 'redacted', declared: hidden };
  };
}

/** Two entries may name one member: AWS holds what either declares. */
const worst = (found: Array<{ verdict: DeclaredVerdict; declared: unknown }>) =>
  found.find((f) => f.verdict === 'equal') ??
  found.find((f) => f.verdict === 'redacted') ??
  found[0];

/**
 * The keys where AWS may hold a member the parent declares and its snapshot lacks: a separate
 * record may have named it too when the snapshot was taken, so the snapshot says nothing of it.
 */
function judgedKeys(
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): JudgedKey[] {
  const byKey = new Map((SPECS_BY_PARENT.get(resourceType) ?? []).map((s) => [s.key, s]));
  return [...byKey.values()].flatMap((spec): JudgedKey[] => {
    const path = spec.key.split('.');
    const [recorded, live, declared] = [baseline, aws, properties].map((bag) => getAt(bag, path));
    if (spec.statementId !== undefined) {
      const [r, l, d] = [recorded, live, declared].map((v) => statementsOf(v)?.statements);
      return r && l && d ? [{ spec, path, live: l, judge: statementJudge(r, d) }] : [];
    }
    if (spec.fields === undefined || !Array.isArray(recorded) || !Array.isArray(live)) return [];
    const judge = memberJudge(spec, recorded, bagsOf(spec, declared));
    return [{ spec, path, live, judge }];
  });
}

/** `aws` without each of those members AWS holds exactly as declared: nothing has drifted. */
export function withoutUnrecordedMembers(
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): Bag {
  let out = aws;
  for (const { spec, path, live, judge } of judgedKeys(resourceType, baseline, aws, properties)) {
    const isEqual = (member: unknown): boolean => judge(member)?.verdict === 'equal';
    if (!live.some(isEqual)) continue;
    const keep = (member: unknown): boolean => !isEqual(member);
    const kept = spec.statementId ? withStatements(getAt(aws, path), keep) : live.filter(keep);
    out = withAt(out, path, kept);
  }
  return out;
}

/** The keys with one the declaration hides the value of, so its live value is not shown. */
export function unrecordedSecretKeys(
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): UnexplainedKey[] {
  return judgedKeys(resourceType, baseline, aws, properties).flatMap(
    ({ spec, path, live, judge }): UnexplainedKey[] => {
      const isUnexplained = (member: unknown): boolean => judge(member)?.verdict === 'redacted';
      if (!live.some(isUnexplained)) return [];
      const statements = spec.statementId !== undefined;
      return [{ key: spec.key, path, isUnexplained, ...(statements && { statements }) }];
    }
  );
}

/**
 * The keys where a revert sends a declared member the snapshot lacks, for its plan to say so.
 * `baseline`: what the revert sends before this, so holding each member a sibling owns.
 */
export function unrecordedChangedKeys(
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties: Bag | undefined
): string[] {
  return judgedKeys(resourceType, baseline, aws, properties)
    .filter(({ live, judge }) => live.some((m) => (judge(m)?.verdict ?? 'equal') !== 'equal'))
    .map(({ spec }) => spec.key);
}

/**
 * What a revert sends, with each of those members as declared. `declared` has its secrets resolved;
 * a key with one that is still redacted goes out as AWS holds it, and is named in `withheld`.
 */
export function withUnrecordedMembers(
  resourceType: string,
  desired: Bag,
  aws: Bag,
  declared: Bag
): { desired: Bag; withheld: Array<{ path: string; reason: string }> } {
  let out = desired;
  const withheld: Array<{ path: string; reason: string }> = [];
  for (const found of judgedKeys(resourceType, desired, aws, declared)) {
    const { spec, path, live, judge } = found;
    const judged = live.flatMap((member) => {
      const judgement = judge(member);
      return judgement === undefined ? [] : [{ member, ...judgement }];
    });
    if (judged.length === 0) continue;
    if (judged.some((j) => j.verdict === 'redacted')) {
      out = withAt(out, path, getAt(aws, path));
      withheld.push({
        path: spec.key,
        reason: `the template declares a ${spec.key} member with a secret value that could not be resolved, and the drift snapshot does not hold that member. Deploy a change to this resource to send it.`,
      });
      continue;
    }
    const sent = new Map<string, unknown>();
    for (const j of judged) {
      const member = j.verdict === 'equal' ? j.member : j.declared;
      sent.set(textOf(member), member);
    }
    const value = getAt(out, path);
    out = withAt(
      out,
      path,
      spec.statementId === undefined
        ? [...(value as unknown[]), ...sent.values()]
        : withStatements(value, () => true, [...sent.values()])
    );
  }
  return { desired: out, withheld };
}
