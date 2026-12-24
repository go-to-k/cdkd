import type { ReadCurrentStateContext } from '../types/resource.js';
import { undeclaredIngressComparedKeys } from './sg-undeclared-ingress.js';
import { undeclaredArchiveRulesComparedKeys } from './undeclared-archive-rules.js';
import { busPolicyRevertDesired } from './event-bus-statements.js';
import { withAwsAddedIpv6Egress, withoutReplacedDefaultEgress } from './sg-egress-holders.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { injectiveKey } from '../state/record-keys.js';
import {
  managedPoliciesDeclaringAttachments,
  previousMaySurvive,
  stripSiblingOwnedMembers,
  type TemplatePolicies,
  type WriterRecord,
} from './iam-sibling-managed-policies.js';
import { stripSiblingOwnedSgRules, withoutLostUndeclaredSgRules } from './sg-sibling-rules.js';
import {
  holdsMaskLeaf,
  valueMentionsDynamicReference,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import {
  isPlainRecord,
  SIBLING_OWNED_ROWS,
  type MemberCounts,
  type SiblingOwnedRow,
  type SiblingWrite,
} from './sibling-owned-members/rows.js';

import {
  redactedSiblingRevertDesired,
  stripRedactedSiblingMembers,
} from './sibling-owned-members/redacted-siblings.js';
import { withLiveHelperOwnedMembers } from './sibling-owned-members/helper-readd.js';
import {
  scalingOwnedPaths,
  withLiveScalingOwnedValues,
} from './sibling-owned-members/scaling-owned.js';
import { withoutUnrecordedMembers } from './sibling-owned-members/unrecorded-members.js';
export { redactedSiblingLimits } from './sibling-owned-members/redacted-siblings.js';
export { SIBLING_OWNED_ROWS } from './sibling-owned-members/rows.js';
export { SIBLING_WRITE_PAIRS, type SiblingWritePair } from './sibling-owned-members/pairs.js';
export {
  scalingOwnedPaths,
  scalingOwnedDifferences,
  formatOwnedPath,
  type ScalingOwnedPath,
} from './sibling-owned-members/scaling-owned.js';

const REMOVE: unique symbol = Symbol('remove');

function getAt(bag: unknown, path: readonly string[]): unknown {
  let node: unknown = bag;
  for (const segment of path) {
    if (!isPlainRecord(node) || !hasOwnKey(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

function hasAt(bag: unknown, path: readonly string[]): boolean {
  let node: unknown = bag;
  for (const segment of path) {
    if (!isPlainRecord(node) || !hasOwnKey(node, segment)) return false;
    node = node[segment];
  }
  return true;
}

function setAt(
  bag: Record<string, unknown>,
  path: readonly string[],
  value: unknown
): Record<string, unknown> {
  const [head, ...rest] = path;
  if (head === undefined) return bag;
  if (rest.length === 0) {
    if (value !== REMOVE) return { ...bag, [head]: value };
    const { [head]: _removed, ...kept } = bag;
    return kept;
  }
  const child = bag[head];
  return isPlainRecord(child) ? { ...bag, [head]: setAt(child, rest, value) } : bag;
}

const pathOf = (row: SiblingOwnedRow): string[] => row.key.split('.');

function parentIdsOf(row: SiblingOwnedRow, physicalId: string): string[] {
  return row.parentIds ? row.parentIds(physicalId) : [physicalId];
}

function ownedByRow(
  resourceType: string,
  physicalId: string | undefined,
  context: ReadCurrentStateContext | undefined
): Array<[SiblingOwnedRow, MemberCounts | undefined]> {
  if (typeof physicalId !== 'string' || physicalId === '') return [];
  const out: Array<[SiblingOwnedRow, MemberCounts | undefined]> = [];
  for (const row of SIBLING_OWNED_ROWS) {
    if (row.parent !== resourceType) continue;
    const ids = new Set(parentIdsOf(row, physicalId));
    const members = new Map<string, number>();
    let any = false;
    for (const sibling of Object.values(context?.siblings ?? {})) {
      if (sibling.resourceType !== row.child || !isPlainRecord(sibling.properties)) continue;
      for (const w of row.writes(sibling.properties, sibling.physicalId)) {
        if (!ids.has(w.parent)) continue;
        any = true;
        if (w.member !== undefined) members.set(w.member, (members.get(w.member) ?? 0) + 1);
      }
    }
    if (any) out.push([row, row.identity ? members : undefined]);
  }
  return out;
}

function effectiveDrop(
  row: SiblingOwnedRow,
  owned: MemberCounts | undefined,
  properties: Record<string, unknown> | undefined
): Map<string, number> {
  const drop = new Map(owned ?? []);
  const identity = row.identity;
  const own = getAt(properties, pathOf(row));
  if (identity === undefined || drop.size === 0 || !Array.isArray(own)) return drop;
  for (const entry of own) {
    const id = identity(entry);
    const n = id === undefined ? undefined : drop.get(id);
    if (n === undefined) continue;
    if (n <= 1) drop.delete(id!);
    else drop.set(id!, n - 1);
  }
  return drop;
}

// KNOWN LIMIT: a Cloud Control readback is unfiltered, so a sibling policy deleted out of band
// also leaves the baseline by name.
function namesDroppedFromBaseline(
  row: SiblingOwnedRow,
  drop: MemberCounts,
  properties: Record<string, unknown> | undefined,
  readback: Record<string, unknown> | undefined
): Set<string> {
  const { nameOf, memberName } = row;
  if (nameOf === undefined || memberName === undefined || readback === undefined) return new Set();
  const liveList = getAt(readback, pathOf(row));
  const live = new Set(Array.isArray(liveList) ? liveList.map((m) => nameOf(m)) : []);
  const own = getAt(properties, pathOf(row));
  const declared = new Set(Array.isArray(own) ? own.map((m) => nameOf(m)) : []);
  const names = new Set<string>();
  for (const id of drop.keys()) {
    const name = memberName(id);
    if (name !== undefined && !live.has(name) && !declared.has(name)) names.add(name);
  }
  return names;
}

function namesChangedInReadback(
  row: SiblingOwnedRow,
  drop: MemberCounts,
  readback: Record<string, unknown> | undefined
): Set<string> {
  const { nameOf, identity } = row;
  const names = new Set<string>();
  if (nameOf === undefined || identity === undefined || readback === undefined) return names;
  const liveList = getAt(readback, pathOf(row));
  if (!Array.isArray(liveList)) return names;
  for (const m of liveList) {
    const id = identity(m);
    if (id !== undefined && drop.has(id)) continue;
    const name = nameOf(m);
    if (name !== undefined) names.add(name);
  }
  return names;
}

function withoutOwned(
  bag: Record<string, unknown>,
  row: SiblingOwnedRow,
  owned: MemberCounts | undefined,
  properties: Record<string, unknown> | undefined,
  readback?: Record<string, unknown>
): Record<string, unknown> {
  const path = pathOf(row);
  if (!hasAt(bag, path)) return bag;
  const declared = hasAt(properties, path);
  if (row.identity === undefined) return declared ? bag : setAt(bag, path, REMOVE);
  const list = getAt(bag, path);
  if (!Array.isArray(list)) return bag;
  const identity = row.identity;
  const drop = effectiveDrop(row, owned, properties);
  if (drop.size === 0) return bag;
  const byName = namesDroppedFromBaseline(row, drop, properties, readback);
  const changed = namesChangedInReadback(row, drop, readback);
  // Each written copy drops only one matching member: a second same-identity member is nobody's
  // and stays compared.
  const left = new Map(drop);
  const kept = list.filter((m) => {
    const id = identity(m);
    const n = id === undefined ? undefined : left.get(id);
    if (n !== undefined && n > 0) {
      const name = row.nameOf?.(m);
      if (name !== undefined && changed.has(name)) return true;
      left.set(id!, n - 1);
      return false;
    }
    const name = row.nameOf?.(m);
    return name === undefined || !byName.has(name);
  });
  if (kept.length === list.length) return bag;
  return setAt(bag, path, kept.length === 0 && row.emptyMeansAbsent && !declared ? REMOVE : kept);
}

export function stripSiblingOwnedParentMembers(
  resourceType: string,
  physicalId: string | undefined,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  const members = stripSiblingOwnedMembers(
    resourceType,
    physicalId,
    baseline,
    aws,
    properties,
    context
  );
  let out = stripSiblingOwnedSgRules(
    resourceType,
    physicalId,
    withoutReplacedDefaultEgress(
      resourceType,
      physicalId,
      members.baseline,
      properties,
      context,
      aws
    ),
    members.aws,
    properties,
    context
  );
  out = {
    baseline: withAwsAddedIpv6Egress(
      resourceType,
      physicalId,
      { recorded: baseline, baseline: out.baseline },
      out.aws,
      properties,
      context
    ),
    aws: out.aws,
  };
  for (const [row, owned] of ownedByRow(resourceType, physicalId, context)) {
    out = {
      baseline: withoutOwned(out.baseline, row, owned, properties, out.aws),
      aws: withoutOwned(out.aws, row, owned, properties),
    };
  }
  const compared = stripRedactedSiblingMembers(
    resourceType,
    physicalId,
    out.baseline,
    out.aws,
    properties,
    context
  );
  const known = withoutUnrecordedMembers(resourceType, compared.baseline, compared.aws, properties);
  const scaled = scalingOwnedPaths(resourceType, physicalId, properties, context);
  if (scaled.length === 0) return { baseline: compared.baseline, aws: known };
  return { baseline: withLiveScalingOwnedValues(compared.baseline, known, scaled), aws: known };
}

export function siblingRecordedMembers(
  resourceType: string,
  physicalId: string | undefined,
  key: string,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): unknown[] {
  const out: unknown[] = [];
  for (const [row, owned] of ownedByRow(resourceType, physicalId, context)) {
    if (row.key !== key || row.memberValue === undefined) continue;
    for (const [member, n] of effectiveDrop(row, owned, properties)) {
      const value = row.memberValue(member);
      for (let i = 0; i < n && value !== undefined; i++) out.push(value);
    }
  }
  return out;
}

export function undeclaredGrantSiblingMembers(
  resourceType: string,
  physicalId: string | undefined,
  grantKeys: readonly string[],
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined,
  notComparedPolicyArns?: ReadonlySet<string>
): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  if (grantKeys.includes('Policies')) {
    out['Policies'] = siblingRecordedMembers(
      resourceType,
      physicalId,
      'Policies',
      properties,
      context
    );
  }
  if (grantKeys.includes('ManagedPolicyArns')) {
    out['ManagedPolicyArns'] = managedPoliciesDeclaringAttachments(
      resourceType,
      context,
      notComparedPolicyArns
    );
  }
  return out;
}

export function siblingOwnedRevertDesired(
  resourceType: string,
  physicalId: string | undefined,
  desired: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> | undefined,
  context: ReadCurrentStateContext | undefined
): Record<string, unknown> {
  // A key the desired bag lacks is left as AWS has it.
  const unset = [
    ...undeclaredIngressComparedKeys(resourceType, physicalId, properties, aws, context),
    ...undeclaredArchiveRulesComparedKeys(resourceType, physicalId, properties, context),
  ]
    .filter((key) => hasOwnKey(aws, key) && !hasOwnKey(desired, key))
    .map((key) => [key, []]);
  let out = stripSiblingOwnedMembers(
    resourceType,
    physicalId,
    unset.length === 0 ? desired : { ...desired, ...Object.fromEntries(unset) },
    aws,
    properties,
    context
  ).baseline;
  out = withoutReplacedDefaultEgress(resourceType, physicalId, out, properties, context, aws);
  out = stripSiblingOwnedSgRules(resourceType, physicalId, out, aws, properties, context).baseline;
  out = withLiveHelperOwnedMembers(resourceType, physicalId, out, aws, properties, context);
  out = withAwsAddedIpv6Egress(
    resourceType,
    physicalId,
    { recorded: desired, baseline: out },
    aws,
    properties,
    context
  );
  for (const [row, owned] of ownedByRow(resourceType, physicalId, context)) {
    const path = pathOf(row);
    const stripped = withoutOwned(out, row, owned, properties, aws);
    const live = getAt(aws, path);
    if (row.identity === undefined) {
      out = stripped;
      continue;
    }
    const drop = effectiveDrop(row, owned, properties);
    if (!Array.isArray(live) || drop.size === 0) {
      out = stripped;
      continue;
    }
    const identity = row.identity;
    const strippedList = getAt(stripped, path);
    const kept = Array.isArray(strippedList)
      ? strippedList
      : row.emptyMeansAbsent && strippedList === undefined
        ? []
        : undefined;
    if (kept === undefined || !hasAt(stripped, path.slice(0, -1))) {
      out = stripped;
      continue;
    }
    const result = [...kept];
    const room = new Map(drop);
    const keyOf = (m: unknown): string => identity(m) ?? JSON.stringify(m) ?? '';
    live.forEach((m, index) => {
      const id = identity(m);
      const n = id === undefined ? undefined : room.get(id);
      if (n === undefined || n <= 0) return;
      let at = 0;
      for (let j = index - 1; j >= 0; j--) {
        const pos = result.findIndex((r) => keyOf(r) === keyOf(live[j]));
        if (pos >= 0) {
          at = pos + 1;
          break;
        }
      }
      result.splice(at, 0, m);
      room.set(id!, n - 1);
    });
    out =
      result.length === kept.length && Array.isArray(strippedList)
        ? stripped
        : setAt(stripped, path, result);
  }
  out = redactedSiblingRevertDesired(resourceType, physicalId, out, aws, properties, context);
  out = busPolicyRevertDesired({ resourceType, physicalId, properties }, out, aws, context);
  const scaled = scalingOwnedPaths(resourceType, physicalId, properties, context);
  return scaled.length === 0 ? out : withLiveScalingOwnedValues(out, aws, scaled);
}

export interface StoppedTableMembers {
  row: SiblingOwnedRow;
  members: MemberCounts | undefined;
}

export function tableMembersSiblingsStoppedWriting(
  previous: Readonly<Record<string, WriterRecord>>,
  next: Readonly<Record<string, WriterRecord>>,
  oldMaySurvive: (logicalId: string) => boolean = () => false,
  templatePolicies?: TemplatePolicies
): Map<string, StoppedTableMembers[]> {
  const encode = (row: number, parent: string, member: string | undefined): string =>
    injectiveKey(row, parent, member === undefined ? '' : `m:${member}`);
  const writesOf = (record: WriterRecord): Array<[number, SiblingWrite]> => {
    const props = record.properties;
    if (!isPlainRecord(props)) return [];
    const out: Array<[number, SiblingWrite]> = [];
    SIBLING_OWNED_ROWS.forEach((row, index) => {
      if (row.child !== record.resourceType) return;
      for (const w of row.writes(props, record.physicalId)) out.push([index, w]);
    });
    return out;
  };
  const count = (into: Map<string, number>, key: string): void => {
    into.set(key, (into.get(key) ?? 0) + 1);
  };
  const nextCount = new Map<string, number>();
  for (const record of Object.values(next)) {
    for (const [i, w] of writesOf(record)) count(nextCount, encode(i, w.parent, w.member));
  }
  const prevCount = new Map<string, number>();
  const touched = new Map<string, { row: number; members: Set<string> | undefined }>();
  for (const [logicalId, record] of Object.entries(previous)) {
    const writes = writesOf(record);
    if (writes.length === 0) continue;
    if (previousMaySurvive(logicalId, record, next, oldMaySurvive, templatePolicies)) continue;
    for (const [i, w] of writes) {
      count(prevCount, encode(i, w.parent, w.member));
      const target = injectiveKey(i, w.parent);
      let entry = touched.get(target);
      if (entry === undefined) {
        entry = { row: i, members: w.member === undefined ? undefined : new Set() };
        touched.set(target, entry);
      }
      if (w.member !== undefined) entry.members?.add(w.member);
    }
  }
  const result = new Map<string, StoppedTableMembers[]>();
  if (touched.size === 0) return result;
  for (const [logicalId, record] of Object.entries(next)) {
    const id = record.physicalId;
    if (typeof id !== 'string' || id === '') continue;
    const entries: StoppedTableMembers[] = [];
    SIBLING_OWNED_ROWS.forEach((row, index) => {
      if (row.parent !== record.resourceType) return;
      const ids = [...new Set(parentIdsOf(row, id))];
      const sum = (counts: Map<string, number>, member: string | undefined): number =>
        ids.reduce((n, pid) => n + (counts.get(encode(index, pid, member)) ?? 0), 0);
      const members = new Set<string>();
      let wholeKey = false;
      for (const pid of ids) {
        const entry = touched.get(injectiveKey(index, pid));
        if (entry === undefined) continue;
        if (entry.members === undefined) wholeKey = true;
        else for (const m of entry.members) members.add(m);
      }
      if (wholeKey) {
        if (sum(nextCount, undefined) === 0) entries.push({ row, members: undefined });
        return;
      }
      const stopped = new Map<string, number>();
      for (const m of members) {
        const n = sum(prevCount, m) - sum(nextCount, m);
        if (n > 0) stopped.set(m, n);
      }
      if (stopped.size > 0) entries.push({ row, members: stopped });
    });
    if (entries.length > 0) result.set(logicalId, entries);
  }
  return result;
}

export function withoutStoppedTableMembers(
  bag: Record<string, unknown>,
  stopped: readonly StoppedTableMembers[],
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  let out = bag;
  for (const { row, members } of stopped) {
    if (row.identity !== undefined) {
      out = withoutOwned(out, row, members, properties);
      continue;
    }
    const path = pathOf(row);
    const value = getAt(out, path);
    const empty = Array.isArray(value)
      ? value.length === 0
      : isPlainRecord(value) && Object.keys(value).length === 0;
    if (value === undefined || value === null || empty) continue;
    if (hasAt(properties, path)) continue;
    out = setAt(
      out,
      path,
      Array.isArray(value) ? [] : row.unwrittenIsEmptyObject === true ? {} : REMOVE
    );
  }
  return out;
}

export function withoutLostUndeclaredMembers(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> | undefined
): Record<string, unknown> {
  let out = withoutLostUndeclaredSgRules(resourceType, baseline, aws, properties);
  if (resourceType.startsWith('AWS::IAM::')) return out;
  for (const row of SIBLING_OWNED_ROWS) {
    const identity = row.identity;
    if (row.parent !== resourceType || identity === undefined) continue;
    const path = pathOf(row);
    const list = getAt(out, path);
    if (!Array.isArray(list)) continue;
    const keep = new Set<string>();
    let unidentified = false;
    const declared = getAt(properties, path);
    for (const source of [declared, getAt(aws, path)]) {
      if (!Array.isArray(source)) continue;
      for (const entry of source) {
        const id = identity(entry);
        if (id === undefined) unidentified = true;
        else keep.add(id);
      }
    }
    if (Array.isArray(declared) && declared.some(holdsUnreadableValue)) unidentified = true;
    if (unidentified) continue;
    const kept = list.filter((entry) => {
      const id = identity(entry);
      return id === undefined || keep.has(id);
    });
    if (kept.length !== list.length) out = setAt(out, path, kept);
  }
  return out;
}

function holdsUnreadableValue(entry: unknown): boolean {
  return holdsMaskLeaf(entry) || valueMentionsDynamicReference(entry);
}
