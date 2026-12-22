import { canonicalJson, isPlainRecord } from './rows.js';
import {
  SPECS_BY_PARENT,
  type RedactedSiblingRecord,
  type RedactedSiblingSpec,
  declaredMatches,
  getAt,
  groupNamesOf,
  isDefaultEgress,
  matchMember,
  memberBag,
  namesParent,
  statementsOf,
} from './redacted-siblings.js';

type Bag = Record<string, unknown>;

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
  bag: Bag
): boolean {
  return siblings.some((s) => matchMember(spec, s.properties!, s.physicalId, bag) !== 'no');
}

/**
 * True when the readback holds a member that neither the record, a known sibling nor an AWS
 * default accounts for: it may be written by a record of another stack.
 */
export function hasUnexplainedMember(
  resourceType: string,
  physicalId: string | undefined,
  readback: Bag,
  properties: Bag | undefined,
  siblings: Readonly<Record<string, RedactedSiblingRecord>>
): boolean {
  const specs = SPECS_BY_PARENT.get(resourceType);
  if (specs === undefined || typeof physicalId !== 'string' || physicalId === '') return false;
  const names = groupNamesOf(properties, readback);
  const byKey = new Map<string, RedactedSiblingSpec[]>();
  for (const spec of specs) byKey.set(spec.key, [...(byKey.get(spec.key) ?? []), spec]);
  for (const [key, forKey] of byKey) {
    const path = key.split('.');
    const live = getAt(readback, path);
    if (isEmpty(live)) continue;
    const declared = getAt(properties, path);
    const writers = forKey.map((spec) => ({
      spec,
      known: Object.values(siblings).filter(
        (s) =>
          s.resourceType === spec.child &&
          isPlainRecord(s.properties) &&
          namesParent(spec, s.properties, physicalId, names) !== false
      ),
    }));
    const first = forKey[0]!;
    if (first.fields !== undefined) {
      const members = Array.isArray(live) ? live : [];
      const unexplained = members.some((member) => {
        const bag = memberBag(first, member);
        return (
          bag !== undefined &&
          !isDefaultEgress({ spec: first, path }, properties, bag) &&
          declaredMatches({ spec: first, path }, properties, bag).length === 0 &&
          !writers.some(({ spec, known }) => explains(spec, known, bag))
        );
      });
      if (unexplained) return true;
      continue;
    }
    if (declared === undefined) {
      if (writers.every(({ known }) => known.length === 0)) return true;
      continue;
    }
    if (first.statementId === undefined) continue;
    const own = new Set((statementsOf(declared)?.statements ?? []).map(canonicalJson));
    const sids = new Set([
      ...(statementsOf(declared)?.statements ?? []).map((s) => (s as Bag | null)?.['Sid']),
      ...writers.flatMap(({ known }) => known.map((s) => s.properties![first.statementId!])),
    ]);
    const extra = (statementsOf(live)?.statements ?? []).some((s) => {
      const sid = (s as Bag | null)?.['Sid'];
      return !own.has(canonicalJson(s)) && (sid === undefined || !sids.has(sid));
    });
    if (extra) return true;
  }
  return false;
}
