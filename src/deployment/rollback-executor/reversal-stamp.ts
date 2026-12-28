import type { S3StateBackend } from '../../state/s3-state-backend.js';
import type { RollbackJournalSegment } from '../../types/rollback-journal.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from './messages.js';
import type { CompletedOperation } from './types.js';

export type ReversalFact = NonNullable<CompletedOperation['reversal']>;
export type ReversedNewCopy = ReversalFact['newCopy'];

/**
 * Stamps the journaled op with its finished reversal. False while no save has landed since, so
 * the caller asks again after the next one; true once stamped or given up.
 */
export type RecordReversal = (op: CompletedOperation, fact: ReversalFact) => Promise<boolean>;

export interface ReversalStampTarget {
  backend: Pick<S3StateBackend, 'rewriteRollbackJournalOperations'>;
  stackName: string;
  region: string;
  logger: { debug?: ((message: string) => void) | undefined };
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

function sameFact(a: ReversalFact | undefined, b: ReversalFact): boolean {
  return (
    a !== undefined &&
    a.newCopy === b.newCopy &&
    a.newCopyId === b.newCopyId &&
    a.oldCopy === b.oldCopy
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
  return async (op, fact) => {
    if (op.changeType !== 'UPDATE') return true;
    if (!target.saved()) return false;
    op.reversal = fact;
    if (target.writable?.() === false) return true;
    try {
      await target.backend.rewriteRollbackJournalOperations(
        target.stackName,
        target.region,
        (journaled, segment) => {
          if (!ours(segment) || !sameJournaledOp(journaled, op)) return journaled;
          return sameFact(journaled.reversal, fact) ? journaled : { ...journaled, reversal: fact };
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

/** The copies a reversal re-created, as against one it re-adopted: only those are noted for the settle. */
const recreatedOldCopies = new WeakSet<CompletedOperation>();

export function noteOldCopyRecreated(op: CompletedOperation): void {
  recreatedOldCopies.add(op);
}

export function oldCopyRecreated(op: CompletedOperation): boolean {
  return recreatedOldCopies.has(op);
}

/**
 * The reversals of one replay waiting for a landed step save: a later op's step save also holds a
 * restored record whose own step save failed. A save outside the steps stamps nothing.
 */
export class PendingReversalStamps {
  private readonly pending = new Map<CompletedOperation, () => ReversalFact>();
  private readonly record: RecordReversal | undefined;
  private readonly done = new WeakSet<CompletedOperation>();

  constructor(record: RecordReversal | undefined) {
    this.record = record;
  }

  get active(): boolean {
    return this.record !== undefined;
  }

  add(op: CompletedOperation, fact: () => ReversalFact): void {
    if (this.record !== undefined && !this.done.has(op)) this.pending.set(op, fact);
  }

  async flush(): Promise<void> {
    if (this.record === undefined) return;
    for (const [op, fact] of [...this.pending]) {
      if (!(await this.record(op, fact()))) continue;
      this.pending.delete(op);
      this.done.add(op);
    }
  }
}
