import type { ResourceChange, ResourceState, StackState } from '../types/state.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import {
  isSegmentSupersededBySuccess,
  supersededJournalSegmentsOf,
} from '../types/state/superseded-journal-segments.js';
import type { FailedOperation } from './rollback-executor/types.js';
import { deepEqualJsonValue } from './secret-redaction/redact-path/json-equality.js';

type Bag = Readonly<Record<string, unknown>>;

export interface ResentUpdate {
  readonly attempted: Bag;
  /** The keys that update changed. */
  readonly keys: ReadonlySet<string>;
}

function resentOf(op: FailedOperation, record: ResourceState): ResentUpdate | undefined {
  const { attemptedProperties: attempted, previousState: before } = op;
  if (
    op.changeType !== 'UPDATE' ||
    op.acceptedWrite !== true ||
    op.replacementAttempt !== undefined ||
    op.oldDeletedBeforeCreate === true ||
    attempted === undefined ||
    before === undefined ||
    before.physicalId !== record.physicalId ||
    before.resourceType !== record.resourceType ||
    !deepEqualJsonValue(before.properties ?? {}, record.properties ?? {})
  ) {
    return undefined;
  }
  const recorded = record.properties ?? {};
  const keys = [...new Set([...Object.keys(recorded), ...Object.keys(attempted)])].filter(
    (key) => !deepEqualJsonValue(recorded[key], attempted[key])
  );
  return keys.length === 0 ? undefined : { attempted, keys: new Set(keys) };
}

/**
 * The updates an earlier deploy left failed after AWS accepted a write of them. The record still
 * holds the values before, so a template equal to it would look unchanged. Only the newest
 * operation on a resource counts.
 */
export function updatesToResend(
  state: Pick<StackState, 'resources' | 'supersededJournalSegments'>,
  segments: readonly RollbackJournalSegment[] | null | undefined
): Map<string, ResentUpdate> {
  const out = new Map<string, ResentUpdate>();
  if (!Array.isArray(segments)) return out;
  const stamp = supersededJournalSegmentsOf(state);
  const decided = new Set<string>();
  for (const segment of [...(segments as readonly RollbackJournalSegment[])].reverse()) {
    if (isSegmentSupersededBySuccess(stamp, segment)) continue;
    for (const op of segment.failedOperations ?? []) {
      if (decided.has(op.logicalId)) continue;
      decided.add(op.logicalId);
      if (!Object.hasOwn(state.resources, op.logicalId)) continue;
      const resent = resentOf(op, state.resources[op.logicalId]!);
      if (resent !== undefined) out.set(op.logicalId, resent);
    }
    for (const op of segment.operations ?? []) decided.add(op.logicalId);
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

const sharesIdentity = (a: unknown, b: unknown): boolean =>
  isBag(a) && isBag(b) && IDENTITY_KEYS.some((key) => a[key] !== undefined && a[key] === b[key]);

/** The recorded value plus the entries only the failed update had, so the update removes them. */
function withAttemptedOnly(recorded: unknown, attempted: unknown, desired: unknown): unknown {
  if (Array.isArray(attempted)) {
    if (recorded !== undefined && !Array.isArray(recorded)) return recorded;
    const known: unknown[] = [
      ...((recorded as unknown[] | undefined) ?? []),
      ...(Array.isArray(desired) ? (desired as unknown[]) : []),
    ];
    const extra = (attempted as unknown[]).filter(
      (entry) => !known.some((k) => deepEqualJsonValue(k, entry) || sharesIdentity(k, entry))
    );
    return extra.length === 0
      ? recorded
      : [...((recorded as unknown[] | undefined) ?? []), ...extra];
  }
  if (!isBag(attempted) || (recorded !== undefined && !isBag(recorded))) return recorded;
  const extra = Object.entries(attempted).filter(
    ([key]) =>
      !(recorded !== undefined && Object.hasOwn(recorded, key)) &&
      !(isBag(desired) && Object.hasOwn(desired, key))
  );
  return extra.length === 0 ? recorded : { ...recorded, ...Object.fromEntries(extra) };
}

/**
 * The provider compares both sides, so a key the template left as recorded takes what the failed
 * update sent as its previous value. A key it changed differs already, and only gains the entries
 * the failed update alone had.
 */
export function previousAsSent(
  previous: Record<string, unknown>,
  desired: Bag,
  resent: ResentUpdate | undefined
): Record<string, unknown> {
  if (resent === undefined) return previous;
  const out = { ...previous };
  for (const key of resent.keys) {
    const attempted = resent.attempted[key];
    const value = deepEqualJsonValue(previous[key], desired[key])
      ? attempted
      : withAttemptedOnly(previous[key], attempted, desired[key]);
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}
