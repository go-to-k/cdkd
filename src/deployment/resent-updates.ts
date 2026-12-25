import type { ResourceChange, ResourceState, StackState } from '../types/state.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import {
  isSegmentSupersededBySuccess,
  supersededJournalSegmentsOf,
} from '../types/state/superseded-journal-segments.js';
import type { FailedOperation } from './rollback-executor/types.js';
import { isRedactedRecordedValue } from '../provisioning/redacted-delete-address.js';
import { unsettledPropertiesOf } from '../state/unsettled-properties.js';
import { deepEqualJsonValue } from './secret-redaction/redact-path/json-equality.js';

type Bag = Readonly<Record<string, unknown>>;

export interface ResentUpdate {
  /** What each failed update sent, newest first. AWS may hold any of them, or the record. */
  readonly attempts: readonly Bag[];
  /** The keys those updates changed. */
  readonly keys: ReadonlySet<string>;
}

/** Whether the record is still the one this operation started from. */
function startedFromRecord(op: FailedOperation, record: ResourceState): boolean {
  const before = op.previousState;
  return (
    op.changeType === 'UPDATE' &&
    op.replacementAttempt === undefined &&
    op.oldDeletedBeforeCreate !== true &&
    before !== undefined &&
    before.physicalId === record.physicalId &&
    before.resourceType === record.resourceType &&
    deepEqualJsonValue(before.properties ?? {}, record.properties ?? {})
  );
}

/** The failed attempts an unchanged record still starts from, newest first. */
function failedAttempts(
  state: Pick<StackState, 'resources' | 'supersededJournalSegments'>,
  segments: readonly RollbackJournalSegment[] | null | undefined
): Map<string, FailedOperation[]> {
  const out = new Map<string, FailedOperation[]>();
  if (!Array.isArray(segments)) return out;
  const stamp = supersededJournalSegmentsOf(state);
  const closed = new Set<string>();
  for (const segment of [...(segments as readonly RollbackJournalSegment[])].reverse()) {
    if (isSegmentSupersededBySuccess(stamp, segment)) continue;
    for (const op of [...(segment.failedOperations ?? [])].reverse()) {
      if (closed.has(op.logicalId)) continue;
      const record = Object.hasOwn(state.resources, op.logicalId)
        ? state.resources[op.logicalId]
        : undefined;
      if (record === undefined || !startedFromRecord(op, record)) closed.add(op.logicalId);
      else out.set(op.logicalId, [...(out.get(op.logicalId) ?? []), op]);
    }
    for (const op of segment.operations ?? []) closed.add(op.logicalId);
  }
  return out;
}

/** What each failed update of a resource sent, newest first, for the keys its record names unsettled. */
export function sentByFailedUpdates(
  state: Pick<StackState, 'resources' | 'supersededJournalSegments'>,
  segments: readonly RollbackJournalSegment[] | null | undefined
): Map<string, Bag[]> {
  const out = new Map<string, Bag[]>();
  for (const [logicalId, ops] of failedAttempts(state, segments)) {
    if (unsettledPropertiesOf(state.resources[logicalId]!).size === 0) continue;
    // One AWS refused outright changed nothing.
    const sent = sentOf(
      ops.filter((op) => op.acceptedWrite === true || op.ownUpdateMarked === true)
    );
    if (sent.length > 0) out.set(logicalId, sent);
  }
  return out;
}

const sentOf = (ops: readonly FailedOperation[]): Bag[] =>
  ops.flatMap((op) => (op.attemptedProperties === undefined ? [] : [op.attemptedProperties]));

/**
 * The updates earlier deploys left failed after AWS accepted a write of them. The record still
 * holds the values before, so a template equal to it would look unchanged. An older one counts
 * until the record moved: a later attempt that failed may not have replaced its values.
 */
export function updatesToResend(
  state: Pick<StackState, 'resources' | 'supersededJournalSegments'>,
  segments: readonly RollbackJournalSegment[] | null | undefined
): Map<string, ResentUpdate> {
  const out = new Map<string, ResentUpdate>();
  for (const [logicalId, ops] of failedAttempts(state, segments)) {
    const sent = sentOf(ops.filter((op) => op.acceptedWrite === true));
    const record = state.resources[logicalId]!;
    const recorded = record.properties ?? {};
    // Those converge from what AWS holds.
    const unsettled = unsettledPropertiesOf(record);
    const keys = new Set(
      sent
        .flatMap((bag) =>
          [...Object.keys(recorded), ...Object.keys(bag)].filter(
            (key) => !deepEqualJsonValue(recorded[key], bag[key])
          )
        )
        .filter((key) => !unsettled.has(key))
    );
    if (keys.size > 0) out.set(logicalId, { attempts: sent, keys });
  }
  return out;
}

/** Plans an update for each, where the template and the record agree. */
export function planResentUpdates(
  changes: ReadonlyMap<string, ResourceChange>,
  template: CloudFormationTemplate,
  resent: ReadonlyMap<string, ResentUpdate>
): void {
  for (const [logicalId, { keys }] of resent) {
    const change = changes.get(logicalId);
    if (change?.changeType !== 'NO_CHANGE') continue;
    const desired = template.Resources?.[logicalId]?.Properties ?? {};
    change.changeType = 'UPDATE';
    change.propertyChanges = [...keys].sort().map((path) => ({
      path,
      oldValue: change.currentProperties?.[path],
      newValue: desired[path],
      requiresReplacement: false,
      unsettled: true as const,
    }));
  }
}

const IDENTITY_KEYS = ['Key', 'Id', 'Name', 'PolicyName', 'Sid'] as const;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isMaskedEntry = (entry: unknown): boolean =>
  isRedactedRecordedValue(entry) &&
  !(
    isBag(entry) &&
    IDENTITY_KEYS.some(
      (key) => typeof entry[key] === 'string' && !isRedactedRecordedValue(entry[key])
    )
  );

export const identityKeysOf = (entry: unknown): string[] =>
  isBag(entry) ? IDENTITY_KEYS.filter((key) => entry[key] !== undefined) : [];

export const sharesIdentity = (a: unknown, b: unknown): boolean =>
  isBag(a) && isBag(b) && IDENTITY_KEYS.some((key) => a[key] !== undefined && a[key] === b[key]);

const without = (values: readonly unknown[]): unknown[] => values.filter((v) => v !== undefined);

/**
 * A previous value that makes a provider comparing it with `desired` send all of `desired`,
 * whichever of `held` AWS holds: an entry they do not all hold is absent or differs, and an entry
 * any of them holds beside `desired` is there to be removed.
 */
function previousCovering(
  held: readonly unknown[],
  desired: unknown,
  onMasked: () => void
): unknown {
  if (held.every((value) => deepEqualJsonValue(value, desired))) return desired;
  const differing = held.find(
    (value) => value !== undefined && !deepEqualJsonValue(value, desired)
  );
  const values = without(held);
  const covering = [...values, ...without([desired])];
  let out: unknown = differing;
  if (covering.every(Array.isArray))
    out = listCovering(held as unknown[][], desired as unknown[], onMasked);
  else if (covering.every(isBag)) out = bagCovering(held as Bag[], desired as Bag, onMasked);
  if (!deepEqualJsonValue(out, desired)) return out;
  // Only the order differs, or only an entry nothing may send.
  return Array.isArray(differing)
    ? (differing as unknown[]).filter((entry) => !isMaskedEntry(entry))
    : differing;
}

function bagCovering(
  held: readonly (Bag | undefined)[],
  desired: Bag | undefined,
  onMasked: () => void
): unknown {
  const keys = new Set([...held, desired].flatMap((bag) => Object.keys(bag ?? {})));
  const out = [...keys].flatMap((key) => {
    const value = previousCovering(
      held.map((bag) => bag?.[key]),
      desired?.[key],
      onMasked
    );
    return value === undefined ? [] : [[key, value] as const];
  });
  return out.length === 0 ? undefined : Object.fromEntries(out);
}

function listCovering(
  held: readonly (unknown[] | undefined)[],
  desired: unknown[] | undefined,
  onMasked: () => void
): unknown {
  const out: unknown[] = [];
  const holds = (list: unknown[] | undefined, entry: unknown): boolean =>
    list?.some((other) => deepEqualJsonValue(other, entry)) === true;
  const others = held.flatMap((list) => list ?? []);
  for (const entry of desired ?? []) {
    if (held.every((list) => holds(list, entry))) out.push(entry);
    else {
      const other = others.find((e) => sharesIdentity(e, entry) && !deepEqualJsonValue(e, entry));
      if (other !== undefined) out.push(other);
    }
  }
  for (const entry of others) {
    if (holds(desired, entry) || holds(out, entry)) continue;
    if ([...out, ...(desired ?? [])].some((e) => sharesIdentity(e, entry))) continue;
    // A masked address names nothing in AWS.
    if (isMaskedEntry(entry)) onMasked();
    else out.push(entry);
  }
  return out;
}

/**
 * The provider compares both sides, so each key a failed update changed must still differ.
 * `onMasked` names a key where that update may have added an entry only known masked.
 */
export function previousAsSent(
  previous: Record<string, unknown>,
  desired: Bag,
  resent: ResentUpdate | undefined,
  onMasked: (key: string) => void
): Record<string, unknown> {
  if (resent === undefined) return previous;
  const out = { ...previous };
  for (const key of resent.keys) {
    const value = previousCovering(
      [...resent.attempts.map((bag) => bag[key]), previous[key]],
      desired[key],
      () => onMasked(key)
    );
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}

const ENTRY_NAMES = ['IndexName', 'Region'] as const;
const entryName = (entry: unknown): string | undefined => {
  if (!isBag(entry)) return undefined;
  const key = ENTRY_NAMES.find((name) => typeof entry[name] === 'string');
  return key === undefined ? undefined : `${key}=${String(entry[key])}`;
};

/**
 * The record with the members failed updates added to its maps and named entries, for a read that
 * shows only declared members. A top-level entry only an update named stays out: another tool may own it.
 */
export function withSentMembers(
  recorded: Bag,
  sent: readonly Bag[],
  names: Iterable<string>
): Record<string, unknown> {
  const merge = (held: unknown, other: unknown, top: boolean): unknown => {
    if (Array.isArray(held) && Array.isArray(other)) {
      const list = held as unknown[];
      const added = other as unknown[];
      if (![...list, ...added].every((entry) => entryName(entry) !== undefined)) return held;
      const merged = list.map((entry) => {
        const match = added.find((o) => entryName(o) === entryName(entry));
        return match === undefined ? entry : merge(entry, match, false);
      });
      const known = new Set(list.map(entryName));
      return top ? merged : [...merged, ...added.filter((o) => !known.has(entryName(o)))];
    }
    if (!isBag(held) || !isBag(other)) return held;
    const out: Record<string, unknown> = { ...held };
    for (const [key, value] of Object.entries(other)) {
      // Some reads take tags from the record, so a planned tag would look like one AWS holds.
      if (key === 'Tags') continue;
      out[key] = out[key] === undefined ? value : merge(out[key], value, false);
    }
    return out;
  };
  const out: Record<string, unknown> = { ...recorded };
  for (const name of names) {
    for (const bag of sent) out[name] = merge(out[name], bag[name], true);
  }
  return out;
}
