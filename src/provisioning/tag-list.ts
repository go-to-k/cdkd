/**
 * Never read a malformed `Tags` as empty, which untags: refuse a malformed desired side, and apply
 * a malformed recorded side add-only.
 */

import { markNonRetryable } from '../deployment/retryable-errors.js';
import { safeMsg } from '../utils/display-safe.js';
import { ProvisioningError } from '../utils/error-handler.js';
import { holdsSecretDerivedEntry } from './iam-policy-targets.js';
import { noteTagSend } from './tag-sends.js';

export interface CfnTagEntry {
  Key: string;
  Value: string;
}

export type TagListSide = 'desired' | 'recorded';

export type TagListRead =
  | { kind: 'tags'; tags: CfnTagEntry[]; hidden: number }
  | { kind: 'malformed'; secretDerived: boolean };

export interface TagReadOptions {
  /**
   * `AWS::RDS::DBProxy` / `DBProxyEndpoint` tags may omit `Value` (read as `''`); `null` or object
   * Value stays malformed.
   */
  allowOmittedValue?: boolean;
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isTagEntry(
  entry: unknown,
  options: TagReadOptions
): entry is { Key: string; Value?: string | number | boolean } {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
  const e = entry as Record<string, unknown>;
  const value = e['Value'];
  return (
    typeof e['Key'] === 'string' &&
    e['Key'].length > 0 &&
    (isScalar(value) || (options.allowOmittedValue === true && value === undefined))
  );
}

export const DBPROXY_TAG_OPTIONS: TagReadOptions = { allowOmittedValue: true };
export const DBPROXY_TAGS_WHAT =
  'a list of tags with a non-empty string Key and an optional scalar Value';

function holdsSecretDerivedKey(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.some(
      (e) =>
        typeof e === 'object' &&
        e !== null &&
        holdsSecretDerivedEntry((e as Record<string, unknown>)['Key'])
    )
  );
}

/**
 * Anything but a valid map is returned unchanged so `readTagList` sees it as malformed, not as no
 * tags.
 */
export function tagMapAsList(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.every(([k, v]) => k.length > 0 && isScalar(v))) return value;
  return entries.map(([Key, Value]) => ({ Key, Value }));
}

export function readTagList(
  value: unknown,
  side: TagListSide,
  options: TagReadOptions = {}
): TagListRead {
  if (value === undefined || value === null) return { kind: 'tags', tags: [], hidden: 0 };
  if (!Array.isArray(value) || !value.every((e) => isTagEntry(e, options))) {
    return { kind: 'malformed', secretDerived: holdsSecretDerivedKey(value) };
  }
  const tags: CfnTagEntry[] = value.map((t) => ({ Key: t.Key, Value: String(t.Value ?? '') }));
  const secretKey = (t: CfnTagEntry): boolean => holdsSecretDerivedEntry(t.Key);
  if (side === 'desired') {
    return tags.some(secretKey)
      ? { kind: 'malformed', secretDerived: true }
      : { kind: 'tags', tags, hidden: 0 };
  }
  const kept = tags.filter((t) => !secretKey(t));
  return { kind: 'tags', tags: kept, hidden: tags.length - kept.length };
}

export function refuseMalformedDesiredTags(
  value: unknown,
  resourceType: string,
  logicalId: string,
  physicalId?: string,
  property = 'Tags',
  what = 'a list of tags with a non-empty string Key and a scalar Value',
  options: TagReadOptions = {}
): CfnTagEntry[] {
  const read = readTagList(value, 'desired', options);
  if (read.kind === 'tags') return read.tags;
  const updating = physicalId !== undefined;
  throw markNonRetryable(
    new ProvisioningError(
      safeMsg`${updating ? 'desired ' : ''}${property} of ${resourceType} ${logicalId} is not ${what}` +
        (read.secretDerived
          ? ` (${property} holds a dynamic reference or its mask where a tag key belongs, ` +
            `which names nothing AWS holds)`
          : '') +
        ` — the resource was not ${updating ? 'updated' : 'created'}`,
      resourceType,
      logicalId,
      physicalId
    )
  );
}

export interface TagDiffPlan {
  set: Map<string, string>;
  remove: string[];
  recordedUnreadable: boolean;
  recordedHidden: number;
}

function toTagMap(tags: CfnTagEntry[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const t of tags) m.set(t.Key, t.Value);
  return m;
}

/**
 * For an update that sends `set` and nothing else of `desired`: the plan is noted as what it sent.
 * One that sends other tags too compares with `compareTagLists`.
 */
export function planTagDiff(
  recorded: unknown,
  desired: unknown,
  options: TagReadOptions = {}
): TagDiffPlan {
  const plan = compareTagLists(recorded, desired, options);
  const next = readTagList(desired, 'desired', options);
  if (next.kind === 'tags') {
    const removed = new Set(plan.remove);
    noteTagSend({ declared: toTagMap(next.tags), set: plan.set, removed });
  }
  return plan;
}

/** For a create that carries all of `desired`: what the last holder of these tags had is gone. */
export function noteFreshTags(desired: unknown): void {
  const tags = readTagList(desired, 'desired');
  if (tags.kind !== 'tags') return;
  const declared = toTagMap(tags.tags);
  noteTagSend({ declared, set: declared, removed: new Set(), isFresh: true });
}

export function compareTagLists(
  recorded: unknown,
  desired: unknown,
  options: TagReadOptions = {}
): TagDiffPlan {
  const next = readTagList(desired, 'desired', options);
  if (next.kind === 'malformed') {
    throw new Error('desired Tags is not a list of tags; refuse it before planning the diff');
  }
  const newMap = toTagMap(next.tags);
  const prev = readTagList(recorded, 'recorded', options);
  if (prev.kind === 'malformed') {
    return { set: newMap, remove: [], recordedUnreadable: true, recordedHidden: 0 };
  }
  const oldMap = toTagMap(prev.tags);
  const set = new Map<string, string>();
  for (const [k, v] of newMap) {
    if (oldMap.get(k) !== v) set.set(k, v);
  }
  const remove = [...oldMap.keys()].filter((k) => !newMap.has(k));
  return { set, remove, recordedUnreadable: false, recordedHidden: prev.hidden };
}

export function tagPlanWarning(
  plan: TagDiffPlan,
  resourceType: string,
  id: string
): string | undefined {
  if (plan.recordedUnreadable) {
    return recordedTagsUnreadableWarning(resourceType, id, plan.set.size);
  }
  if (plan.recordedHidden > 0) {
    return safeMsg`The recorded Tags of ${resourceType} ${id} holds ${plan.recordedHidden} key(s) derived from a dynamic reference or its mask, which cdkd cannot name, so it removed none of them. Untag any such key the template no longer names yourself.`;
  }
  return undefined;
}

export function recordedTagsUnreadableWarning(
  resourceType: string,
  id: string,
  applied: number
): string {
  return safeMsg`The recorded Tags of ${resourceType} ${id} is not a list cdkd can read, so cdkd removed no tag and applied the ${applied} desired tag(s) only. Untag any key the template no longer names yourself.`;
}
