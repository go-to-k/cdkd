import { isAwsDefaultEgress, leavesIpv6EgressToAws } from '../sg-egress-holders.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import { bagsOf, declaresTheValues, namedBy, statementVerdict } from './declared-values.js';
import { getAt, isPlainRecord, textOf, withAt } from './rows.js';
import {
  SPECS_BY_PARENT,
  type RedactedSiblingRecord,
  type RedactedSiblingSpec,
  declaredMatches,
  groupNamesOf,
  isDefaultEgress,
  matchMember,
  memberBag,
  namesParent,
  sidOf,
  statementsOf,
} from './redacted-siblings.js';

type Bag = Record<string, unknown>;
type Siblings = Readonly<Record<string, RedactedSiblingRecord>>;

const isEmpty = (value: unknown): boolean =>
  value == null ||
  value === '' ||
  // An S3 bucket with no notification reads back a disabled EventBridge flag.
  value === false ||
  (Array.isArray(value) && value.length === 0) ||
  (isPlainRecord(value) && Object.values(value).every(isEmpty));

function explains(
  spec: RedactedSiblingSpec,
  siblings: readonly RedactedSiblingRecord[],
  bag: Bag,
  certain: boolean
): boolean {
  return siblings.some((s) => {
    const match = matchMember(spec, s.properties!, s.physicalId, bag);
    return match === 'yes' || (match === 'maybe' && !(certain && isRedacted(s)));
  });
}

const isRedacted = (sibling: RedactedSiblingRecord): boolean =>
  isRedactedRecordedValue(sibling.properties);

/** AWS adds `::/0` to a group that allows all IPv4 egress once its VPC gains an IPv6 block. */
const isAddedIpv6Egress = (
  spec: RedactedSiblingSpec,
  bag: Bag,
  properties: Bag | undefined
): boolean =>
  spec.key === 'SecurityGroupEgress' &&
  isAwsDefaultEgress(bag, 'ipv6') &&
  leavesIpv6EgressToAws(undefined, properties, []);

/** A key holding what no record, known sibling or AWS default accounts for. */
export interface UnexplainedKey {
  key: string;
  path: string[];
  /** Which members of the list, or statements of the policy. Absent: the whole value. */
  isUnexplained?: (member: unknown) => boolean;
  statements?: true;
}

interface Writers {
  spec: RedactedSiblingSpec;
  known: RedactedSiblingRecord[];
}

function unexplainedListMember(
  spec: RedactedSiblingSpec,
  path: string[],
  live: readonly unknown[],
  properties: Bag | undefined,
  writers: readonly Writers[],
  certain: boolean
): (member: unknown) => boolean {
  const entries = bagsOf(spec, getAt(properties, path));
  // One that names the member and declares another value does not account for what AWS holds.
  const declared = (bag: Bag): string[] => {
    const matches = declaredMatches({ spec, path }, properties, bag);
    if (!matches.includes('yes')) return matches;
    return namedBy(spec, entries, bag).some((entry) => declaresTheValues(spec, entry, bag))
      ? ['yes']
      : [];
  };
  // A declaration with a secret matches any member it might be, but accounts for only one.
  const unsure = live.flatMap((member) => {
    const bag = memberBag(spec, member);
    const matches = bag === undefined ? [] : declared(bag);
    return matches.length > 0 && !matches.includes('yes') ? [bag!] : [];
  });
  const own = getAt(properties, path);
  const candidates = (Array.isArray(own) ? own : []).filter((entry) => {
    const source = memberBag(spec, entry);
    return source && unsure.some((bag) => matchMember(spec, source, undefined, bag) === 'maybe');
  });
  const tooMany = unsure.length > candidates.length;
  return (member) => {
    const bag = memberBag(spec, member);
    if (bag === undefined || isDefaultEgress({ spec, path }, properties, bag)) return false;
    if (isAddedIpv6Egress(spec, bag, properties)) return false;
    const matches = declared(bag);
    if (matches.includes('yes') || (matches.length > 0 && !tooMany)) return false;
    return !writers.some((w) => explains(w.spec, w.known, bag, certain));
  };
}

function unexplainedStatement(
  statementId: string,
  declared: unknown,
  writers: readonly Writers[]
): (statement: unknown) => boolean {
  const statements = statementsOf(declared)?.statements ?? [];
  const sids = new Set(
    writers.flatMap(({ known }) => known.map((s) => s.properties![statementId]))
  );
  return (statement) => {
    const sid = sidOf(statement);
    if (sid !== undefined && sids.has(sid)) return false;
    return !statements.some((own) => {
      const verdict = statementVerdict(own, statement);
      return (
        verdict === 'equal' || (verdict === 'redacted' && sid !== undefined && sidOf(own) === sid)
      );
    });
  };
}

/**
 * The one decision on what another stack's record may have written. `previous`: a baseline whose
 * members are already recorded, so are not asked about again. `certain`: a redacted sibling's own
 * member was already taken out, so one it only may have written is not explained by it.
 */
export function unexplainedKeys(
  resourceType: string,
  physicalId: string | undefined,
  readback: Bag,
  properties: Bag | undefined,
  siblings: Siblings,
  { previous, certain = false }: { previous?: Readonly<Bag> | undefined; certain?: boolean } = {}
): UnexplainedKey[] {
  const specs = SPECS_BY_PARENT.get(resourceType);
  if (specs === undefined || typeof physicalId !== 'string' || physicalId === '') return [];
  const names = groupNamesOf(properties, readback);
  const byKey = new Map<string, RedactedSiblingSpec[]>();
  for (const spec of specs) byKey.set(spec.key, [...(byKey.get(spec.key) ?? []), spec]);
  const out: UnexplainedKey[] = [];
  for (const [key, forKey] of byKey) {
    const path = key.split('.');
    const live = getAt(readback, path);
    if (isEmpty(live)) continue;
    const before = getAt(previous, path);
    const isDocument = forKey[0]!.statementId !== undefined;
    if (before !== undefined && textOf(before, isDocument) === textOf(live, isDocument)) continue;
    const declared = getAt(properties, path);
    const writers = forKey.map((spec) => ({
      spec,
      known: Object.values(siblings).filter((s) => {
        if (s.resourceType !== spec.child || !isPlainRecord(s.properties)) return false;
        const named = namesParent(spec, s.properties, physicalId, names);
        return named === true || (named === undefined && !(certain && isRedacted(s)));
      }),
    }));
    const first = forKey[0]!;
    const recordedIn = (members: unknown): ((member: unknown) => boolean) => {
      const recorded = new Set(Array.isArray(members) ? members.map((m) => textOf(m)) : []);
      return (member) => recorded.has(textOf(member));
    };
    if (first.fields !== undefined) {
      if (!Array.isArray(live)) continue;
      const open = unexplainedListMember(first, path, live, properties, writers, certain);
      const recorded = recordedIn(before);
      const isUnexplained = (m: unknown): boolean => open(m) && !recorded(m);
      if (live.some(isUnexplained)) out.push({ key, path, isUnexplained });
      continue;
    }
    // Beside a known writer, a statement id still tells whose each statement is.
    const wholeKey =
      first.statementId === undefined || writers.every(({ known }) => known.length === 0);
    if (declared === undefined && wholeKey) {
      if (first.chosenByAws?.some((name) => (properties?.[name] ?? null) !== null)) continue;
      if (writers.every(({ known }) => known.length === 0)) out.push({ key, path });
      continue;
    }
    if (first.statementId === undefined) continue;
    const open = unexplainedStatement(first.statementId, declared, writers);
    const recorded = recordedIn(statementsOf(before)?.statements);
    const isUnexplained = (s: unknown): boolean => open(s) && !recorded(s);
    if ((statementsOf(live)?.statements ?? []).some(isUnexplained)) {
      out.push({ key, path, isUnexplained, statements: true });
    }
  }
  return out;
}

/** True when the readback holds a member that may be written by a record of another stack. */
export function hasUnexplainedMember(...args: Parameters<typeof unexplainedKeys>): boolean {
  return unexplainedKeys(...args).length > 0;
}

/** `bag` without what `keys` lists; a key owned whole goes back to its `previous` value. */
export function withoutUnexplainedMembers(
  bag: Bag,
  keys: readonly UnexplainedKey[],
  previous?: Readonly<Bag>
): Bag {
  let out = bag;
  for (const { path, isUnexplained, statements } of keys) {
    const value = getAt(out, path);
    if (value === undefined) continue;
    if (isUnexplained === undefined) {
      out = withAt(out, path, getAt(previous, path));
      continue;
    }
    const keep = (members: readonly unknown[]): unknown[] =>
      members.filter((m) => !isUnexplained(m));
    if (statements !== true) {
      if (Array.isArray(value)) out = withAt(out, path, keep(value));
      continue;
    }
    const split = statementsOf(value);
    if (split === undefined) continue;
    const policy = { ...split.policy, Statement: keep(split.statements) };
    out = withAt(out, path, typeof value === 'string' ? JSON.stringify(policy) : policy);
  }
  return out;
}
