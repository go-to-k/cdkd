import type { ResourceState } from '../../types/state.js';
import { withNameGenerationReached } from '../../state/name-generation.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { displaySafe } from '../../utils/display-safe.js';
import { canRecordSuperseded, namesSameResource } from '../superseded-resources.js';
import { safe } from './messages.js';
import { queueMovedIdCleanup } from './replay-moved-id-cleanup.js';
import type { RollbackJournalSegment } from '../../types/rollback-journal.js';
import { currentReplaySegmentStart } from '../stack-access-keys.js';
import { deepEqual, movedIdLeftForCleanup } from './plan/classify.js';
import { journaledPreviousState } from './revision-readers.js';
import type { ReplayOpScope } from './replay-scope.js';
import { currentAttemptGuard } from './attempt-guard.js';

/**
 * Whether the id a custom resource's `Update` moved off was sent its `Delete` after all. Only a
 * later `cdkd rollback` has to ask: the automatic one runs before any cleanup. A copy state could
 * never list, or one its policy kept, says nothing by its absence.
 */
export function movedOffIdAlreadyDeleted(
  s: Pick<ReplayOpScope, 'op' | 'stateResources'> & {
    movedIdCleanups?: Pick<ReplayOpScope['movedIdCleanups'], 'listedCopies' | 'leftLiveReaders'>;
    ctx: Pick<ReplayOpScope['ctx'], 'supersededResources'>;
  },
  previous: ResourceState
): boolean {
  if (s.op.oldPhysicalIdDeleteSent === true) return true;
  if (s.ctx.supersededResources === undefined || !canRecordSuperseded(previous, {})) return false;
  // The live list: a newer segment of this run may have added the copy, or deleted it.
  const listed = s.movedIdCleanups?.listedCopies?.() ?? s.ctx.supersededResources;
  const policy = s.stateResources[s.op.logicalId]?.updateReplacePolicy;
  if (policy === 'Retain' || policy === 'Snapshot') return false;
  if (listed.some((entry) => namesSameResource(entry.state, previous))) return false;
  // A newer segment of this run moved off it under a policy that keeps it, which no row says.
  const keptByPolicy = s.movedIdCleanups?.leftLiveReaders.some(
    (r) => r.byPolicy === true && namesSameResource(r.record, previous)
  );
  if (keptByPolicy === true) return false;
  return !Object.entries(s.stateResources).some(
    ([logicalId, record]) => logicalId !== s.op.logicalId && namesSameResource(record, previous)
  );
}

/**
 * Whether an older deploy's journaled update, of any resource, goes back to `sent`: deleting it now
 * would leave that update's rollback nothing to go back to.
 */
export function olderSegmentRestores(
  older: readonly Pick<RollbackJournalSegment, 'operations'>[],
  sent: ResourceState
): boolean {
  return older.some((segment) =>
    (segment.operations ?? []).some(
      (op) => movedIdLeftForCleanup(op) && namesSameResource(op.previousState!, sent)
    )
  );
}

/** The segments a journal, oldest first, holds before `segment`; all of them when it holds it not. */
export function segmentsBefore(
  journaled: readonly RollbackJournalSegment[],
  segment: RollbackJournalSegment
): readonly RollbackJournalSegment[] {
  const at = journaled.findIndex(
    (kept) => kept.timestamp === segment.timestamp && kept.runId === segment.runId
  );
  return at === -1 ? journaled : journaled.slice(0, at);
}

/**
 * Whether a newer deploy's handler answered `previous`'s id again with other settings. A rollback
 * then kept that copy as the newer deploy left it, so its handler must be sent the old settings;
 * one that answers an id again answers this one.
 */
export function movedOffIdWasReused(
  s: Pick<ReplayOpScope, 'movedIdCleanups'>,
  previous: ResourceState
): boolean {
  const since = currentReplaySegmentStart();
  const differs = (copy: ResourceState): boolean =>
    namesSameResource(copy, previous) &&
    !deepEqual(copy.properties ?? {}, previous.properties ?? {});
  return (
    (since !== undefined &&
      (s.movedIdCleanups.listedCopies?.() ?? []).some(
        (entry) => entry.supersededAt > since && differs(entry.state)
      )) ||
    s.movedIdCleanups.leftLiveReaders.some((r) => r.attempt === undefined && differs(r.record))
  );
}

/**
 * As CloudFormation, no handler call: an `Update` may make a new object on every call, whose id
 * would take the record's place while the original waits for a delete.
 */
export async function replayMovedIdReadopt(
  s: ReplayOpScope,
  current: ResourceState
): Promise<void> {
  const { op, ctx, logger, mask, stateResources } = s;
  // Not the re-pointed one: nothing is sent here, so the reader sweep must still see the old values.
  const previous = journaledPreviousState(op)!;
  const { provider, provisionedBy } = ctx.providerRegistry.getProviderFor({
    resourceType: op.resourceType,
    provisionedBy: current.provisionedBy ?? op.provisionedBy,
  });
  const shown = displaySafe(
    mask(String(displayPhysicalId(previous.resourceType, previous.physicalId)))
  );
  await currentAttemptGuard()?.admit({
    logicalId: op.logicalId,
    physicalId: current.physicalId,
    resourceType: current.resourceType,
    kind: 'move',
  });
  stateResources[op.logicalId] = withNameGenerationReached(
    previous,
    op.logicalId,
    op.nameGeneration
  );
  s.moves?.noteKnown?.(current.physicalId);
  await queueMovedIdCleanup(
    s.movedIdCleanups,
    s,
    op,
    current,
    { physicalId: previous.physicalId, oldPhysicalIdLeftForCleanup: true },
    { provider, provisionedBy, secrets: s.secrets }
  );
  logger.info(
    mask(`  Rollback: ${safe(op.logicalId)} restored to its previous physical id (${shown})`)
  );
  await s.afterOp?.(op.logicalId);
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
    stackName: s.stackName,
    operation: 'UPDATE',
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    ...(op.provisionedBy && { provisionedBy: op.provisionedBy }),
  });
}
