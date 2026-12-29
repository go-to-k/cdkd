import type { HeldCredentialReaders, ResourceState } from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { shownLogicalId } from './messages.js';
import {
  noteLeftLiveCopy,
  type LeftLiveReader,
  type MovedIdCleanupQueue,
} from './replay-moved-id-cleanup.js';
import { registryHolders, type RegistryHolders } from './delete-gate.js';
import type { CompletedOperation } from './types.js';

export interface PendingNewCopy {
  /** Resolves true once the new copy is gone (deleted, or a record holds it). */
  finish: () => Promise<boolean>;
  /** Keeps it listed in `supersededResources`; absent when no entry can list it. */
  keep?: ((reason: string, held?: HeldCredentialReaders) => Promise<void>) | undefined;
  /** Keeps it with no entry: noted in the registry, reported, and stamped kept. */
  keepUnlisted: (reason: string, remedy: string) => Promise<void>;
}

const UNLISTED_REMEDY =
  'It is no longer tracked by cdkd; delete it manually once nothing uses it';

/**
 * A replay's new-copy deletes against the copies it left live and records nowhere: one a moved-off
 * id still queued reads waits for the cleanup, which may delete that id. An unlistable copy whose
 * delete is deferred is itself such a copy until it is gone.
 */
export function leftLiveNewCopies(run: {
  queue: MovedIdCleanupQueue;
  newCopies: ReadonlyMap<string, ResourceState>;
  settledReadersOf: (op: CompletedOperation) => string[];
  failedReadersOf: (op: CompletedOperation) => string[];
  /** Ids whose copy listed in `supersededResources` now reads `op`'s new copy. */
  listedReadersOf: (op: CompletedOperation) => string[];
}) {
  // The delete gate's own verdict, so a route decides as the send will.
  const of = (op: CompletedOperation): RegistryHolders =>
    registryHolders(
      { kind: 'new-copy', logicalId: op.logicalId, physicalId: op.physicalId ?? '' },
      run.queue
    );
  const waiting: Array<[CompletedOperation, PendingNewCopy, readonly string[]]> = [];
  const tracked = new Map<CompletedOperation, LeftLiveReader>();
  const copyOf = (op: CompletedOperation): ResourceState =>
    run.newCopies.get(op.logicalId) ?? {
      physicalId: op.physicalId ?? '',
      resourceType: op.resourceType,
      properties: op.properties ?? {},
    };
  const why = (holders: readonly string[], listed: readonly string[] = []): string =>
    [
      ...(holders.length === 0
        ? []
        : [
            safeMsg`${holders.map(shownLogicalId).join(', ')}, left in AWS by this rollback without a record, still ${holders.length === 1 ? 'uses' : 'use'} it`,
          ]),
      ...(listed.length === 0
        ? []
        : [
            safeMsg`${listed.map(shownLogicalId).join(', ')}, a moved-off id this rollback keeps listed for the next deploy, still ${listed.length === 1 ? 'uses' : 'use'} it`,
          ]),
    ].join('; ');
  const keepUntracked = async (
    op: CompletedOperation,
    pending: PendingNewCopy,
    reason: string
  ): Promise<void> => {
    noteLeftLiveCopy(run.queue, op.logicalId, copyOf(op), 'unrecorded');
    await pending.keepUnlisted(reason, UNLISTED_REMEDY);
  };
  const finish = async (op: CompletedOperation, pending: PendingNewCopy): Promise<void> => {
    if (!(await pending.finish())) return;
    const entry = tracked.get(op);
    tracked.delete(op);
    const at = entry === undefined ? -1 : run.queue.leftLiveReaders.indexOf(entry);
    if (at >= 0) run.queue.leftLiveReaders.splice(at, 1);
  };
  const wait = (op: CompletedOperation, pending: PendingNewCopy): void => {
    waiting.push([op, pending, of(op).queued]);
  };
  return {
    of,
    finish,
    /** Until it is gone, an unlistable new copy whose delete is deferred is a copy left live. */
    track: (op: CompletedOperation): void => {
      if (tracked.has(op)) return;
      const entry: LeftLiveReader = { logicalId: op.logicalId, record: copyOf(op) };
      tracked.set(op, entry);
      run.queue.leftLiveReaders.push(entry);
    },
    /**
     * An unlistable copy (no `keep`) a copy left live reads stays untracked; one only a queued
     * moved-off id reads waits for the cleanup. False when nothing left live reads it.
     */
    holdOrWait: async (op: CompletedOperation, pending: PendingNewCopy): Promise<boolean> => {
      const holders = of(op);
      if (holders.leftLive.length > 0) await keepUntracked(op, pending, why(holders.leftLive));
      else if (holders.queued.length > 0) wait(op, pending);
      else return false;
      return true;
    },
    queuedOnly: (op: CompletedOperation): boolean => {
      const settled = run.settledReadersOf(op);
      const { queued } = of(op);
      return (
        run.failedReadersOf(op).length === 0 &&
        settled.length > 0 &&
        settled.every((id) => queued.includes(id))
      );
    },
    wait,
    /** After the cleanup: delete what nothing left live or kept from the queue reads now. */
    settle: async (): Promise<void> => {
      for (const [op, pending, queued] of waiting.splice(0)) {
        const leftLive = of(op).leftLive;
        const listed = run.listedReadersOf(op);
        const keptListed = queued.filter((id) => listed.includes(id) && !leftLive.includes(id));
        if (leftLive.length + keptListed.length === 0) await finish(op, pending);
        else if (pending.keep === undefined) {
          await keepUntracked(op, pending, why(leftLive, keptListed));
        } else await pending.keep(why(leftLive, keptListed));
      }
    },
  };
}
