import type { HeldCredentialReaders, ResourceState } from '../../types/state.js';
import { asIsMessage, safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from './messages.js';
import {
  leftLiveCopyReaders,
  noteLeftLiveCopy,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';
import type { CompletedOperation, RollbackExecutorContext, RollbackReplayResult } from './types.js';

export interface PendingNewCopy {
  finish: () => Promise<void>;
  keep?: ((reason: string, held?: HeldCredentialReaders) => Promise<void>) | undefined;
}

/**
 * A replay's new-copy deletes against the copies it left live and records nowhere: one an
 * unlisted moved-off id still queued reads waits for the cleanup, which may delete that id.
 */
export function leftLiveNewCopies(run: {
  queue: MovedIdCleanupQueue;
  newCopies: ReadonlyMap<string, ResourceState>;
  ctx: Pick<RollbackExecutorContext, 'logger'>;
  result: Pick<RollbackReplayResult, 'warnings'>;
  settledReadersOf: (op: CompletedOperation) => string[];
  failedReadersOf: (op: CompletedOperation) => string[];
}) {
  const of = (op: CompletedOperation) => leftLiveCopyReaders(run.queue, op.logicalId);
  const waiting: Array<[CompletedOperation, PendingNewCopy]> = [];
  const why = (holders: readonly string[]): string =>
    safeMsg`${holders.map(shownLogicalId).join(', ')}, left in AWS by this rollback without a record, still ${holders.length === 1 ? 'uses' : 'use'} it`;
  /** No entry can list `op`'s new copy, and a copy no record names reads it: it stays, untracked. */
  const keepUntracked = (op: CompletedOperation): void => {
    const copy = run.newCopies.get(op.logicalId) ?? {
      physicalId: op.physicalId ?? '',
      resourceType: op.resourceType,
      properties: op.properties ?? {},
    };
    noteLeftLiveCopy(run.queue, op.logicalId, copy, 'unrecorded');
    run.ctx.logger.warn(
      safeMsg`  ⚠ Rollback: old ${shownLogicalId(op.logicalId)} re-created, but its new resource was not deleted: ` +
        safeMsg`${asIsMessage(why(of(op).leftLive))}. It is no longer tracked by cdkd; delete it manually once nothing uses it.`
    );
    run.result.warnings++;
  };
  return {
    of,
    holds: (op: CompletedOperation): boolean => Object.values(of(op)).some((ids) => ids.length > 0),
    keepUntracked,
    queuedOnly: (op: CompletedOperation): boolean => {
      const settled = run.settledReadersOf(op);
      const { queued } = of(op);
      return (
        run.failedReadersOf(op).length === 0 &&
        settled.length > 0 &&
        settled.every((id) => queued.includes(id))
      );
    },
    wait: (op: CompletedOperation, pending: PendingNewCopy): void => {
      waiting.push([op, pending]);
    },
    /** After the cleanup: delete what nothing left live reads now, keep the rest. */
    settle: async (): Promise<void> => {
      for (const [op, pending] of waiting.splice(0)) {
        const holders = of(op).leftLive;
        if (holders.length === 0) await pending.finish();
        else if (pending.keep === undefined) keepUntracked(op);
        else await pending.keep(why(holders));
      }
    },
  };
}
