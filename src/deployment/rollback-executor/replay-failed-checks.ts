import { unsettledPropertiesOf } from '../../state/unsettled-properties.js';
import { type RolledBackCreate } from '../../state/name-generation.js';
import type {
  ResourceState,
  StackOrphanRecord,
  SupersededResourceRecord,
} from '../../types/state.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { RollbackInlinePolicyWriters } from '../inline-policy-claims.js';
import type { LeftLiveReaders, MovedIdCleanupQueue } from './replay-moved-id-cleanup.js';
import type { RevisionMoves } from './revision-readers.js';
import type { NewCopyVerdict } from './plan/new-copy.js';
import type { RecordRecreate } from './recreate-stamp.js';
import {
  type RollbackExecutorContext,
  type FailedOperation,
  type FailedOpActionKind,
} from './types.js';
import { recordUnderIdIsNotOwn } from './plan.js';
import type { UnrestoredReplacements } from './unrestored-replacements.js';
import {
  askForeignHolder,
  createdResourceStillThere,
  orphanNeedsIdentity,
} from './orphan-identity.js';
import { removeProtectionTypes } from '../../provisioning/remove-protection-types.js';

export function nonEmptyOrUndefined<T>(items: T[]): T[] | undefined {
  return items.length > 0 ? items : undefined;
}

/**
 * Whether a force quit kept the journal's word that the failed update may have changed AWS, but no
 * record of what: the record then names nothing an earlier failure had not left already.
 */
export function ownMarksLost(op: FailedOperation, current: ResourceState): boolean {
  if (op.ownUpdateMarked !== true) return false;
  const earlier = unsettledPropertiesOf(op.previousState);
  return [...unsettledPropertiesOf(current)].every((name) => earlier.has(name));
}

/**
 * Orphans keep deletion protection unless the delete checks cleared them, so AWS's refusal stays
 * the guard.
 */
export function protectionRemovalProven(op: FailedOperation, deleteProven: boolean): boolean {
  if (op.physicalIdRecoveredFromError !== true) return true;
  return (
    deleteProven && (!orphanNeedsIdentity(op) || removeProtectionTypes().includes(op.resourceType))
  );
}

export async function journaledOrphanKeepReason(
  op: FailedOperation & { physicalId: string },
  foreignHolder: NonNullable<RollbackExecutorContext['foreignHolder']>,
  ctx: RollbackExecutorContext
): Promise<{ keep: string; finish?: string } | { retry: string } | 'gone' | undefined> {
  const holding = await askForeignHolder(foreignHolder, op);
  if (holding?.kind === 'held') {
    return {
      keep: `${holding.by} holds a resource of that type under the same physical id now`,
      finish: 'it now belongs to that stack: leave it to that stack',
    };
  }
  if (holding?.kind === 'unreadable' && holding.byAlias === true) {
    return { keep: `${holding.what}, so whether another stack holds it is unknown` };
  }
  if (holding?.kind === 'unreadable') {
    return {
      retry: `${holding.what} leaves open whether another stack holds it now; once that record can be read (re-deploy or inspect it with ${proseQuoted(cdkdRemedy('cdkd state show'), '`')}, or retry when the bucket is reachable), re-run`,
    };
  }
  // Identity is read before an unconditioned delete; a name reused in between is not caught.
  const created = await createdResourceStillThere(op, ctx);
  if (created === 'gone') return 'gone';
  if (created === 'mismatch') {
    return {
      keep: 'the resource now under that id is another one (its identity differs from the one the failed deploy recorded, so its name was reused)',
    };
  }
  if (created === 'unproven') {
    const journaled = op.createdResourceIdentity;
    return typeof journaled === 'string' && journaled !== ''
      ? {
          retry:
            'its live identity could not be read, so nothing proves the resource now under that id is the one it created',
        }
      : {
          keep: 'nothing proves the resource now under that id is the one it created (the journal recorded no identity for it; it may have been deleted and its name reused)',
        };
  }
  return undefined;
}

export function ownRecord(
  stateResources: Record<string, ResourceState>,
  logicalId: string
): ResourceState | undefined {
  return Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
}

/** Whether the op's outcome is its own record's, for `RollbackInlinePolicyWriters.noteOutcome`. */
export function failedOpSettledItsRecord(
  op: FailedOperation,
  action: FailedOpActionKind,
  stateResources: Record<string, ResourceState>,
  recordBefore: ResourceState | undefined,
  pending: ReadonlySet<FailedOperation>
): boolean {
  return (
    action === 'skip-failed-noop' ||
    action === 'skip-failed-mismatch' ||
    action === 'skip-failed-superseded' ||
    action === 'skip-failed-replaced-deleted' ||
    ownRecord(stateResources, op.logicalId) !== recordBefore ||
    (recordUnderIdIsNotOwn(op, stateResources) &&
      !pending.has(op) &&
      (action === 'delete-failed-create' ||
        action === 'delete-failed-create-with-final-snapshot' ||
        action === 'orphan-failed-create-retain'))
  );
}

export function withKeysFrom(
  bag: Record<string, unknown>,
  source: Record<string, unknown> | undefined,
  keys: readonly string[]
): Record<string, unknown> {
  const out = { ...bag };
  for (const key of keys) {
    if (source !== undefined && Object.hasOwn(source, key)) out[key] = source[key];
    else delete out[key];
  }
  return out;
}

export interface OwnUnsettled {
  names: ReadonlySet<string>;
  items: ReadonlyMap<string, ReadonlySet<string>>;
  lateSuccess: boolean;
}

export interface ReplayFailedOperationsOptions {
  afterOp?: (logicalId: string) => Promise<void> | void;
  isInterrupted?: () => boolean;
  /** Must fire before afterOp saves state, or a crash loses the only record of a live AWS resource. */
  onOrphan?: (record: StackOrphanRecord) => void;
  onRolledBackCreate?: (create: RolledBackCreate) => void;
  /**
   * True only for a failed-only segment: replayRollback returns early there without emitting the
   * ROLLBACK_STARTED / ROLLBACK_FINISHED envelope.
   */
  emitEnvelope?: boolean;
  inlinePolicyWriters?: RollbackInlinePolicyWriters;
  onSuperseded?: (entry: SupersededResourceRecord) => void;
  onSupersededSettled?: (entry: SupersededResourceRecord) => void;
  movedIdCleanups?: MovedIdCleanupQueue;
  forDestroy?: boolean;
  ownDeadline?: boolean;
  /**
   * Converge only this run's unsettled names/items; names left by earlier failed deploys stay for
   * the next deploy.
   */
  previousFromRecord?: ReadonlyMap<string, OwnUnsettled>;
  /**
   * The run's own failed updates to undo from what they sent, except the names they marked, which
   * converge from AWS; same rule for earlier names.
   */
  ownUpdateAsSent?: ReadonlyMap<string, OwnUnsettled>;
  revisionMoves?: RevisionMoves;
  recordRecreate?: RecordRecreate | undefined;
  /** `cdkd rollback --orphan`: records whose resource this rollback leaves in AWS. */
  orphanLogicalIds?: ReadonlySet<string>;
  /** The copies the run lists for a later delete (the automatic rollback's included). */
  listedCopies?: () => readonly SupersededResourceRecord[];
  /** Records a newer segment's replay dropped while their resource stays live. */
  leftLiveReaders?: LeftLiveReaders;
  unrestoredSecrets?: ReadonlySet<string> | undefined;
  /** Replacements the completed-op replay did not restore: a revert naming their old copy waits. */
  unrestoredReplacements?: UnrestoredReplacements | undefined;
  /** Resolvers a reverted schema must not re-create: orphaned, or with a completed op to revert. */
  leaveResolvers?: ReadonlySet<string>;
  /** Nested stacks `--orphan` names. */
  leaveNestedStacks?: ReadonlySet<string>;
  /** Pre-deploy records of the resolvers a completed op updated in place. */
  resolverRecords?: ReadonlyMap<string, ResourceState>;
  newCopyOf?: ((op: FailedOperation) => NewCopyVerdict) | undefined;
}
