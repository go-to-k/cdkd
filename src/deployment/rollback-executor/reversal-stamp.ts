import type { S3StateBackend } from '../../state/s3-state-backend.js';
import type { RollbackJournalSegment } from '../../types/rollback-journal.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from './messages.js';
import { deepEqual } from './plan/classify.js';
import type { CompletedOperation, RollbackReplayResult } from './types.js';

export type ReversalFact = NonNullable<CompletedOperation['reversal']>;
export type ReversedNewCopy = ReversalFact['newCopy'];

/**
 * Stamps the journaled op with its finished reversal. False while no save has landed since, so
 * the caller asks again after the next one; true once stamped or given up. `restamp`: the op was
 * stamped already, so only the fact moves on and no save need land for it.
 */
export type RecordReversal = (
  op: CompletedOperation,
  /** Absent for an in-place revert, stamped for its `maskedValuesLeft` alone. */
  fact: ReversalFact | undefined,
  restamp?: boolean
) => Promise<boolean>;

export interface ReversalStampTarget {
  backend: Pick<S3StateBackend, 'rewriteRollbackJournalOperations'>;
  stackName: string;
  region: string;
  logger: {
    debug?: ((message: string) => void) | undefined;
    warn?: ((message: string) => void) | undefined;
  };
  writable?: () => boolean;
  /** Whether the last state save landed. */
  saved: () => boolean;
}

function sameJournaledOp(journaled: CompletedOperation, op: CompletedOperation): boolean {
  return (
    journaled.logicalId === op.logicalId &&
    journaled.changeType === 'UPDATE' &&
    journaled.physicalId === op.physicalId
  );
}

function sameFact(a: ReversalFact | undefined, b: ReversalFact | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.newCopy === b.newCopy &&
    a.newCopyId === b.newCopyId &&
    a.oldCopy === b.oldCopy &&
    a.newCopyDeleted === b.newCopyDeleted
  );
}

/**
 * The stamp is a re-run's only proof that this rollback, not a deploy whose save never landed,
 * left the record on the old copy: written only once a save holding the restored record landed.
 */
export function journalReversalStamp(
  target: ReversalStampTarget,
  ours: (segment: RollbackJournalSegment) => boolean
): RecordReversal {
  return async (op, fact, restamp = false) => {
    if (op.changeType !== 'UPDATE') return true;
    if (!restamp && !target.saved()) return false;
    if (fact !== undefined) op.reversal = fact;
    const { maskedValuesLeft } = op;
    if (target.writable?.() === false) return true;
    try {
      await target.backend.rewriteRollbackJournalOperations(
        target.stackName,
        target.region,
        (journaled, segment) => {
          if (!ours(segment) || !sameJournaledOp(journaled, op)) return journaled;
          const moved = fact !== undefined && !sameFact(journaled.reversal, fact);
          const left =
            maskedValuesLeft !== undefined &&
            !deepEqual(journaled.maskedValuesLeft, maskedValuesLeft);
          if (!moved && !left) return journaled;
          return {
            ...journaled,
            ...(moved && { reversal: fact }),
            ...(left && { maskedValuesLeft }),
          };
        }
      );
    } catch (error) {
      // Only what a re-run re-derives is lost: the listed-reader warning and the marker settle.
      target.logger.debug?.(
        safeMsg`Could not record in the rollback journal that ${shownLogicalId(op.logicalId)} was reversed: ${displaySafe(describeAwsFailure(error).detail)}`
      );
    }
    return true;
  };
}

/** Stamps the journaled op whose copy a delete of this rollback removed or found gone. */
export type RecordCopyDeleted = (...ops: CompletedOperation[]) => Promise<void>;

/** A fact about AWS, not about state: no save need land before it. */
export function journalCopyDeletedStamp(
  target: Omit<ReversalStampTarget, 'saved'>,
  ours: (segment: RollbackJournalSegment) => boolean
): RecordCopyDeleted {
  return async (...deleted) => {
    const ops = deleted.filter((op) => op.copyDeleted !== true);
    if (ops.length === 0) return;
    for (const op of ops) op.copyDeleted = true;
    if (target.writable?.() === false) return;
    try {
      await target.backend.rewriteRollbackJournalOperations(
        target.stackName,
        target.region,
        (journaled, segment) =>
          ours(segment) &&
          journaled.copyDeleted !== true &&
          ops.some(
            (op) =>
              journaled.logicalId === op.logicalId &&
              journaled.changeType === op.changeType &&
              journaled.physicalId === op.physicalId
          ) &&
          journaled.physicalId !== journaled.previousState?.physicalId
            ? { ...journaled, copyDeleted: true }
            : journaled
      );
    } catch (error) {
      // A re-run seeds the copy again, holding what it read for that run.
      target.logger.warn?.(
        safeMsg`Could not record in the rollback journal that the copy of ${ops.map((op) => shownLogicalId(op.logicalId)).join(', ')} was deleted: ${displaySafe(describeAwsFailure(error).detail)}`
      );
    }
  };
}

/** The copies a reversal re-created, as against one it re-adopted: only those are noted for the settle. */
const recreatedOldCopies = new WeakSet<CompletedOperation>();

export function noteOldCopyRecreated(op: CompletedOperation): void {
  recreatedOldCopies.add(op);
}

export function oldCopyRecreated(op: CompletedOperation): boolean {
  return recreatedOldCopies.has(op);
}

export type NewCopyDeleted = NonNullable<ReversalFact['newCopyDeleted']>;

/** What a reversal did with its new copy: left it live, or a delete that landed or found it gone. */
const newCopyOutcomes = new WeakMap<CompletedOperation, 'kept' | NewCopyDeleted>();

export function noteNewCopyKept(op: CompletedOperation): void {
  newCopyOutcomes.set(op, 'kept');
}

export function noteNewCopyDeleted(op: CompletedOperation, when: NewCopyDeleted): void {
  newCopyOutcomes.set(op, when);
}

export function newCopyKept(op: CompletedOperation): boolean {
  return newCopyOutcomes.get(op) === 'kept';
}

/** The reversal's fact as far as it got; `policy` answers while the new copy's fate is open. */
export function reversalFact(
  op: CompletedOperation,
  policy: ReversedNewCopy,
  newCopyId: string | undefined
): ReversalFact {
  const outcome = newCopyOutcomes.get(op);
  const deleted = outcome === undefined || outcome === 'kept' ? undefined : outcome;
  return {
    newCopy: outcome === 'kept' ? 'retained' : deleted !== undefined ? 'deleted' : policy,
    newCopyId,
    oldCopy: oldCopyRecreated(op) ? 'recreated' : 'readopted',
    ...(deleted !== undefined && { newCopyDeleted: deleted }),
  };
}

type Counts = Pick<RollbackReplayResult, 'skipped' | 'failures'>;

/**
 * The reversals of one replay, stamped at a landed step save and again whenever their fact moves
 * on (the new copy's delete lands or it is kept): a later op's step save also holds a restored
 * record whose own step save failed. A save outside the steps stamps nothing.
 */
export class PendingReversalStamps {
  private readonly pending = new Map<CompletedOperation, (() => ReversalFact) | undefined>();
  private readonly record: RecordReversal | undefined;
  private readonly stamped = new Map<CompletedOperation, ReversalFact | undefined>();
  private readonly refused = new Set<CompletedOperation>();
  /** By op: steps may run together. */
  private readonly steps = new Map<
    CompletedOperation,
    { at: Counts; now: Counts; left: string[] | undefined }
  >();
  /** Logical ids whose step save has not returned: another step's save may not hold their record. */
  private readonly saving = new Set<string>();

  constructor(record: RecordReversal | undefined) {
    this.record = record;
  }

  get active(): boolean {
    return this.record !== undefined;
  }

  /** `op`'s step starts: a skip or failure it records from here on refuses its stamps. The counts now. */
  begin(op: CompletedOperation, counts: Counts): Counts {
    const at = { skipped: counts.skipped, failures: counts.failures };
    this.steps.set(op, { at, now: counts, left: op.maskedValuesLeft });
    return at;
  }

  /**
   * The step ended. A skip refuses its stamps; a failure only before its save does (`add`), since a
   * failure after it may be that save's own, which a later save stamps.
   */
  end(op: CompletedOperation, toRunAgain = false): void {
    const step = this.steps.get(op);
    if (toRunAgain) this.restoreMaskedValuesLeft(op);
    if (step !== undefined && step.now.skipped > step.at.skipped) this.refuse(op);
    this.steps.delete(op);
  }

  /**
   * No stamp of an op whose step was recorded as skipped or failed is journaled, or a re-run would
   * take it as done with no read (#9445: a put-back's identity read refused the copy).
   */
  private refuse(op: CompletedOperation): void {
    this.refused.add(op);
    this.pending.delete(op);
    // The step's revert may have set it on `op` in memory; a reader later in this run must not see it.
    this.restoreMaskedValuesLeft(op);
  }

  private restoreMaskedValuesLeft(op: CompletedOperation): void {
    const step = this.steps.get(op);
    if (step === undefined) return;
    if (step.left === undefined) delete op.maskedValuesLeft;
    else op.maskedValuesLeft = step.left;
  }

  private refusedNow(op: CompletedOperation): boolean {
    const step = this.steps.get(op);
    if (
      step !== undefined &&
      (step.now.skipped > step.at.skipped || step.now.failures > step.at.failures)
    ) {
      this.refuse(op);
    }
    return this.refused.has(op);
  }

  add(op: CompletedOperation, fact?: () => ReversalFact): void {
    if (this.record === undefined || this.refusedNow(op)) return;
    this.pending.set(op, fact ?? this.pending.get(op));
  }

  /** Around the save of `logicalId`'s step, landed or not. */
  stepSaving(logicalId: string): void {
    this.saving.add(logicalId);
  }

  stepSaved(logicalId: string): void {
    this.saving.delete(logicalId);
  }

  /** `replayed`: the copy of `op` this replay ran, which the revert wrote its names on. */
  addMaskedValuesLeft(op: CompletedOperation, replayed: CompletedOperation): void {
    if (replayed.maskedValuesLeft === undefined || this.refusedNow(op)) return;
    op.maskedValuesLeft = replayed.maskedValuesLeft;
    this.add(op);
  }

  async flush(): Promise<void> {
    if (this.record === undefined) return;
    for (const [op, fact] of [...this.pending]) {
      if (this.saving.has(op.logicalId)) continue;
      const last = this.stamped.get(op);
      const next = fact?.();
      const restamp = this.stamped.has(op);
      if (restamp && sameFact(last, next)) continue;
      if (await this.record(op, next, restamp)) this.stamped.set(op, next);
    }
  }
}
