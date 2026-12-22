import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import { nestedUnsetVerdictsFor } from '../../../provisioning/nested-unset-revert-verdicts.js';
import type { UnsetRevertRoute } from '../../../provisioning/unset-revert-verdicts.js';
import { defineOwnKey, hasOwnKey, ownValue } from '../../../utils/own-keys.js';
import { isPlainRecord } from './revert-merge.js';

type Bag = Record<string, unknown>;

export interface NestedUnsetRevert {
  readonly desired: Bag;
  readonly withheld: ReadonlyArray<{ path: string; reason: string }>;
}

const LIST_SEGMENT = /^\[(.+)\]$/;

/**
 * Clears each drifted nested member the baseline lacks and AWS holds. A member `declared` names is
 * left alone: a baseline recorded before cdkd read that member lacks it too.
 */
export function withNestedUnsetCleared(
  route: UnsetRevertRoute,
  resourceType: string,
  bags: { desired: Bag; live: Bag; declared: Bag },
  changes: readonly PropertyDrift[]
): NestedUnsetRevert {
  let desired = bags.desired;
  const withheld: Array<{ path: string; reason: string }> = [];
  for (const [path, verdict] of Object.entries(nestedUnsetVerdictsFor(route, resourceType))) {
    if (verdict.verdict !== 'reset-by-value' && verdict.verdict !== 'irreversible') continue;
    const segments = path.split('.');
    if (!changes.some((change) => covers(change.path, segments))) continue;
    const intoEmpty = verdict.verdict === 'reset-by-value' && verdict.intoEmptyBlock === true;
    const edit: MemberEdit = (held, live, declared) => {
      if (verdict.verdict === 'irreversible' && verdict.refusedFrom !== undefined) {
        if (live !== verdict.refusedFrom || held === live) return undefined;
      } else if (!holdsNoValue(held) || !holdsNoValue(declared)) {
        return undefined;
      }
      if (verdict.verdict === 'reset-by-value') {
        if (verdict.readsBackCleared?.(live) === true) return undefined;
        return { value: verdict.clear(live, declared) };
      }
      withheld.push({ path: driftPathOf(segments), reason: verdict.reason });
      const sendsLive = verdict.refusedFrom !== undefined || verdict.sendsLive === true;
      return sendsLive ? { value: live } : undefined;
    };
    desired = editMember(desired, bags.live, bags.declared, segments, edit, intoEmpty) as Bag;
  }
  return { desired, withheld };
}

/**
 * Drops from `aws` a member the baseline lacks and AWS holds only as its cleared spelling, so a
 * cleared member is not reported as drift.
 */
export function withoutClearedNestedMembers(
  route: UnsetRevertRoute,
  resourceType: string,
  baseline: Bag,
  aws: Bag
): Bag {
  let out = aws;
  for (const [path, verdict] of Object.entries(nestedUnsetVerdictsFor(route, resourceType))) {
    if (verdict.verdict !== 'reset-by-value' || verdict.readsBackCleared === undefined) continue;
    out = dropCleared(baseline, out, path.split('.'), verdict.readsBackCleared) as Bag;
  }
  return out;
}

/** An empty block or list, at any depth, holds its place but no value. */
function holdsNoValue(value: unknown): boolean {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return true;
  return isPlainRecord(value) && Object.values(value).every(holdsNoValue);
}

/** Many reads record an unset block as `{}`, and the provider turns the whole block off for it. */
function isEmptyBlock(value: unknown): boolean {
  return isPlainRecord(value) && Object.keys(value).length === 0;
}

/** The comparator reports a list as a whole, so a path below one drifts at the list. */
function driftPathOf(segments: readonly string[]): string {
  const list = segments.findIndex((segment) => LIST_SEGMENT.test(segment));
  return (list === -1 ? segments : segments.slice(0, list)).join('.');
}

function covers(changed: string, segments: readonly string[]): boolean {
  const path = driftPathOf(segments);
  return changed === path || path.startsWith(`${changed}.`) || changed.startsWith(`${path}.`);
}

function sameElement(items: unknown, key: string, element: unknown): unknown {
  if (!Array.isArray(items) || !isPlainRecord(element)) return undefined;
  const id = ownValue(element, key);
  if (id === undefined) return undefined;
  const matches = items.filter((item) => isPlainRecord(item) && ownValue(item, key) === id);
  return matches.length === 1 ? matches[0] : undefined;
}

function memberOf(node: unknown, key: string): unknown {
  return isPlainRecord(node) ? ownValue(node, key) : undefined;
}

type MemberEdit = (
  held: unknown,
  live: unknown,
  declared: unknown
) => { value: unknown } | undefined;

function editMember(
  desired: unknown,
  live: unknown,
  declared: unknown,
  [segment, ...rest]: readonly string[],
  edit: MemberEdit,
  intoEmpty: boolean
): unknown {
  const key = LIST_SEGMENT.exec(segment!)?.[1];
  if (key !== undefined) {
    if (!Array.isArray(desired)) return desired;
    const next = desired.map((item) => {
      const liveItem = sameElement(live, key, item);
      return liveItem === undefined
        ? item
        : editMember(item, liveItem, sameElement(declared, key, item), rest, edit, intoEmpty);
    });
    return next.some((item, i) => item !== desired[i]) ? next : desired;
  }
  if (!isPlainRecord(desired)) return desired;
  const liveMember = memberOf(live, segment!);
  if (liveMember === undefined || liveMember === null) return desired;
  const held = ownValue(desired, segment!);
  if (rest.length > 0) {
    if (held === undefined || (!intoEmpty && isEmptyBlock(held))) return desired;
    const child = editMember(held, liveMember, memberOf(declared, segment!), rest, edit, intoEmpty);
    return child === held ? desired : withMember(desired, segment!, child);
  }
  const edited = edit(held, liveMember, memberOf(declared, segment!));
  return edited === undefined ? desired : withMember(desired, segment!, edited.value);
}

function dropCleared(
  baseline: unknown,
  aws: unknown,
  [segment, ...rest]: readonly string[],
  cleared: (value: unknown) => boolean
): unknown {
  const key = LIST_SEGMENT.exec(segment!)?.[1];
  if (key !== undefined) {
    if (!Array.isArray(aws)) return aws;
    const next = aws.map((item) => {
      const recorded = sameElement(baseline, key, item);
      return recorded === undefined ? item : dropCleared(recorded, item, rest, cleared);
    });
    return next.some((item, i) => item !== aws[i]) ? next : aws;
  }
  if (!isPlainRecord(baseline) || !isPlainRecord(aws) || !hasOwnKey(aws, segment!)) return aws;
  const live = ownValue(aws, segment!);
  const recorded = ownValue(baseline, segment!);
  if (rest.length > 0) {
    if (isEmptyBlock(recorded)) return aws;
    const child = dropCleared(recorded, live, rest, cleared);
    return child === live ? aws : withMember(aws, segment!, child);
  }
  if (!holdsNoValue(recorded) || !cleared(live)) return aws;
  if (recorded !== undefined) return withMember(aws, segment!, recorded);
  const { [segment!]: _cleared, ...others } = aws;
  return others;
}

function withMember(node: Bag, key: string, value: unknown): Bag {
  const out: Bag = { ...node };
  defineOwnKey(out, key, value);
  return out;
}
