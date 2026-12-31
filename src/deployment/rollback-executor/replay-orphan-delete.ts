import { createdDeleteVerdict } from './plan/new-copy-readers.js';
import { owedDeleteContext } from '../../state/unsettled-properties.js';
import { getStackRecords } from '../stack-records-scope.js';
import { noteRolledBackCreate, replayStackMask, settledReadersWhy } from './replay-scope.js';
import { sendGatedDelete } from './delete-gate.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { prepareCreateRollbackFinalSnapshot } from './names.js';
import {
  safe,
  effectiveProvisionedBy,
  throwIfDeleteSkipped,
  recordRollbackSkip,
  rollbackCannotAddress,
  skipUnaddressableReplay,
  keptForAnotherHolder,
  shownLogicalId,
  rerunRollbackPhrase,
} from './messages.js';
import { refusedHolders, refusedReadersWayOut } from './invalid-refusals.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { markNonRetryable } from '../retryable-errors.js';
import type { ReplayOpScope } from './replay-scope.js';
import { convertDeleteBag } from '../scalar-coerce.js';
import { noteRetainedResource } from '../../provisioning/providers/create-token-ledger.js';
import { keepRetainedAccessKeys } from '../stack-access-keys.js';
import { noteLeftLiveCopy } from './replay-moved-id-cleanup.js';
import { currentAttemptGuard } from './attempt-guard.js';

/** Each id under its own type: the record may hold another type than the op created. */
async function keepLetGo(
  op: ReplayOpScope['op'],
  record: { resourceType: string; physicalId: unknown } | undefined
): Promise<void> {
  if (record === undefined) {
    await noteRetainedResource(op.resourceType, op.logicalId, op.physicalId);
    return;
  }
  if (record.resourceType === op.resourceType) {
    await noteRetainedResource(op.resourceType, op.logicalId, record.physicalId, op.physicalId);
    return;
  }
  // Each id keeps under its own type; the ledger rotates for the op's type, as before.
  await noteRetainedResource(op.resourceType, op.logicalId, op.physicalId);
  await keepRetainedAccessKeys(record.resourceType, op.logicalId, record.physicalId);
}

export async function replayOrphanFlag(s: ReplayOpScope): Promise<void> {
  const { op, stateResources, stackName, ctx, afterOp, logger, mask } = s;
  if (op.changeType === 'CREATE') {
    // Take id and route from the record, not `op`: `--orphan` skips the id checks, so
    // `op.physicalId` may be deleted or stale.
    const record = stateResources[op.logicalId];
    const orphanFlagProvisionedBy = effectiveProvisionedBy(record, op.provisionedBy);
    s.createRollbackRoute = orphanFlagProvisionedBy;
    // Mints no orphan record on purpose: `--orphan` means leave it alone, so the next deploy must
    // not re-adopt it.
    await keepLetGo(op, record);
    if (record) getStackRecords()?.ccCreateKeys?.retain(op.logicalId, record);
    s.moves?.noteKnown?.(record?.physicalId ?? '');
    if (record) noteLeftLiveCopy(s.movedIdCleanups, op.logicalId, record, 'orphan');
    delete stateResources[op.logicalId];
    if (record) noteRolledBackCreate(s, op, record);
    logger.info(`  Rollback: Orphaning created resource ${safe(op.logicalId)} (--orphan)`);
    await afterOp?.(op.logicalId);
    ctx.recordEvent?.({
      eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
      stackName,
      operation: 'CREATE',
      logicalId: op.logicalId,
      resourceType: op.resourceType,
      ...(orphanFlagProvisionedBy && { provisionedBy: orphanFlagProvisionedBy }),
      ...(record?.physicalId && {
        physicalId: record.physicalId,
        // `reason` is masked; the `physicalId` field stays exact for cleanup.
        reason: mask(
          `--orphan left ${op.logicalId} (${op.resourceType}) in AWS as ` +
            `${displayPhysicalId(record.resourceType, record.physicalId)} and dropped it from state; it is live, still billing, ` +
            `and no longer tracked by cdkd.`
        ),
      }),
    });
  } else {
    logger.info(`  Rollback: Leaving ${safe(op.logicalId)} at its new state (--orphan)`);
  }
  return;
}

export async function replayOrphanRetain(s: ReplayOpScope): Promise<void> {
  const { op, stateResources, stackName, ctx, result, onOrphan, afterOp, logger, mask } = s;
  const record = stateResources[op.logicalId];
  const orphanProvisionedBy = effectiveProvisionedBy(record, op.provisionedBy);
  s.createRollbackRoute = orphanProvisionedBy;
  // Keep the state record, not an AWS readback: readback-only keys would diff as create-only
  // removals and REPLACE the resource.
  if (record) {
    await currentAttemptGuard()?.admit({
      logicalId: op.logicalId,
      physicalId: record.physicalId,
      resourceType: record.resourceType,
      kind: 'move',
    });
  }
  await keepLetGo(op, record);
  if (record) {
    s.moves?.noteKnown?.(record.physicalId);
    getStackRecords()?.ccCreateKeys?.retain(op.logicalId, record);
    const orphaned = { logicalId: op.logicalId, orphanedAt: Date.now(), state: record };
    result.orphaned.push(orphaned);
    // Must precede `afterOp`, which saves state.
    onOrphan?.(orphaned);
    noteLeftLiveCopy(s.movedIdCleanups, op.logicalId, record, 'policy');
  }
  delete stateResources[op.logicalId];
  noteRolledBackCreate(s, op, record);
  logger.info(
    `  Rollback: Leaving ${safe(op.logicalId)} (${safe(op.resourceType)}) in AWS ` +
      `(DeletionPolicy: Retain)${record?.physicalId ? safeMsg` as ${mask(String(displayPhysicalId(record.resourceType, record.physicalId)))}` : ''} — removed from state`
  );
  await afterOp?.(op.logicalId);
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
    stackName,
    operation: 'CREATE',
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    ...(orphanProvisionedBy && { provisionedBy: orphanProvisionedBy }),
    ...(record?.physicalId && {
      physicalId: record.physicalId,
      reason: mask(
        `DeletionPolicy: Retain left ${op.logicalId} (${op.resourceType}) in AWS as ` +
          `${displayPhysicalId(record.resourceType, record.physicalId)} and dropped it from state; it is live, still billing, and ` +
          `no longer tracked by cdkd.`
      ),
    }),
  });
  return;
}

export async function replayDelete(s: ReplayOpScope): Promise<void> {
  const { op, stateResources, stackName, ctx, inlinePolicyWriters, afterOp, action, logger, mask } =
    s;
  if (!op.physicalId) {
    logger.warn(`  Rollback: Cannot delete ${safe(op.logicalId)} — no physical ID recorded`);
    recordRollbackSkip(
      s,
      op,
      'No physical id is recorded for the rolled-back CREATE, so the rollback cannot address it to delete it.'
    );
    return;
  }
  const deleteProvisionedBy = effectiveProvisionedBy(
    stateResources[op.logicalId],
    op.provisionedBy
  );
  // Must precede the final-snapshot preparation, which names the snapshot after the id.
  if (
    rollbackCannotAddress(
      stateResources[op.logicalId],
      op.resourceType,
      deleteProvisionedBy,
      op.physicalId
    )
  ) {
    skipUnaddressableReplay(s, logger, op, 'delete created resource');
    return;
  }
  if (await keptForAnotherHolder(s, logger, op, op.physicalId)) return;
  const readers = s.readersOnNewCopy?.();
  const verdict = createdDeleteVerdict(readers);
  const holders = verdict.kind === 'in-use' ? verdict.holders : [];
  if (holders.length > 0) {
    const one = holders.length === 1;
    const { refused, nestedRows, onlyRefused, unrestorable } = refusedHolders(
      stackName,
      ctx.region,
      holders,
      op.logicalId
    );
    throw markNonRetryable(
      new CdkdError(
        safeMsg`Not deleting created ${shownLogicalId(op.logicalId)} yet: ` +
          safeMsg`${holders.map(shownLogicalId).join(', ')} did not revert and still ${one ? 'uses' : 'use'} it ` +
          safeMsg`(${mask(String(displayPhysicalId(op.resourceType, op.physicalId)))}). ` +
          (onlyRefused
            ? `State and the rollback journal keep it.`
            : `State and the rollback journal keep it; re-running ` +
              `${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} reverts ${one ? 'that resource' : 'them'} first, ` +
              ((readers?.settled.length ?? 0) > 0
                ? safeMsg`but ${readers!.settled.map(shownLogicalId).join(', ')}, ${settledReadersWhy(readers!)}, still ${readers!.settled.length === 1 ? 'uses' : 'use'} it: the next ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} decides what it keeps.`
                : 'then deletes it.')) +
          refusedReadersWayOut(ctx, refused, onlyRefused, nestedRows, unrestorable),
        'ROLLBACK_NEW_COPY_IN_USE'
      )
    );
  }
  const settled = verdict.kind === 'held' ? verdict.holders : [];
  if (readers !== undefined && settled.length > 0) {
    const why = settledReadersWhy(readers);
    logger.warn(
      safeMsg`  Rollback: keeping created ${shownLogicalId(op.logicalId)} (${mask(String(displayPhysicalId(op.resourceType, op.physicalId)))}): ` +
        safeMsg`${settled.map(shownLogicalId).join(', ')}, ${why}, still ${settled.length === 1 ? 'uses' : 'use'} it. It stays in state; ` +
        safeMsg`the next ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} decides what it keeps.`
    );
    s.result.warnings++;
    ctx.recordEvent?.({
      eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
      stackName,
      operation: 'CREATE',
      logicalId: op.logicalId,
      resourceType: op.resourceType,
      ...(deleteProvisionedBy && { provisionedBy: deleteProvisionedBy }),
      reason: `Kept: ${settled.length === 1 ? 'a resource' : 'resources'} ${why} still ${settled.length === 1 ? 'uses' : 'use'} it, so the rollback did not delete it.`,
    });
    return;
  }
  s.createRollbackRoute = deleteProvisionedBy;
  const snapshotPolicy = action === 'delete-with-final-snapshot';
  const takeFinalSnapshot = snapshotPolicy && ctx.skipFinalSnapshot !== true;
  let finalSnapshotIdentifier: string | undefined;
  if (takeFinalSnapshot) {
    finalSnapshotIdentifier = await prepareCreateRollbackFinalSnapshot(
      op,
      deleteProvisionedBy,
      ctx,
      mask,
      op.properties,
      { recordedAttributes: stateResources[op.logicalId]?.attributes }
    );
  }
  logger.info(
    `  Rollback: Deleting created resource ${safe(op.logicalId)} (${safe(op.resourceType)})` +
      (takeFinalSnapshot ? ' — DeletionPolicy: Snapshot' : '') +
      (snapshotPolicy && !takeFinalSnapshot
        ? ' — DeletionPolicy: Snapshot NOT taken (--skip-final-snapshot)'
        : '')
  );
  const { provider, provisionedBy: deleteRoutedVia } = ctx.providerRegistry.getProviderFor({
    resourceType: op.resourceType,
    provisionedBy: deleteProvisionedBy,
  });
  const createRollbackClaimed = inlinePolicyWriters.claimedFor(
    op.resourceType,
    op.logicalId,
    stateResources
  );
  const removeProtection = ctx.removeProtection === true;
  const physicalId = op.physicalId;
  const createdDeleteProps = await convertDeleteBag(
    op.resourceType,
    op.properties,
    [s.secrets, ctx.logOnlyNeedlesFor?.(op.logicalId)],
    stateResources[op.logicalId]
  );
  const createRollbackDelete = await sendGatedDelete({
    target: {
      kind: 'created',
      logicalId: op.logicalId,
      physicalId,
      resourceType: stateResources[op.logicalId]?.resourceType ?? op.resourceType,
      provisionedBy: stateResources[op.logicalId]?.provisionedBy ?? op.provisionedBy,
      properties: stateResources[op.logicalId]?.properties ?? op.properties ?? {},
      dependencies: stateResources[op.logicalId]?.dependencies,
    },
    registry: s.movedIdCleanups,
    provider,
    resourceType: op.resourceType,
    properties: createdDeleteProps,
    context: {
      expectedRegion: ctx.region,
      maskStackSecretNames: replayStackMask(s),
      stackHoldersStillAttached: true,
      ...(removeProtection && { removeProtection: true }),
      ...(createRollbackClaimed && { inlinePolicyClaimed: createRollbackClaimed }),
      ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
      ...(ctx.skipFinalSnapshot === true && { skipFinalSnapshot: true }),
      deletionPolicy: snapshotPolicy ? 'Snapshot' : 'Delete',
      recordedAttributes: stateResources[op.logicalId]?.attributes,
      recordedCreateOnlyDrops: stateResources[op.logicalId]?.acceptedCreateOnlyDrops,
      recordedNoEchoLeaves: stateResources[op.logicalId]?.noEchoLeaves,
      recordedTypedPayloadLeaves: stateResources[op.logicalId]?.typedPayloadLeaves,
      recordedCustomResourceStackId: stateResources[op.logicalId]?.customResourceStackId,
      ...owedDeleteContext(stateResources[op.logicalId]),
      maskSecrets: mask,
    },
    printing: s,
    retry: { ...s, removeProtection },
    marks: { marks: ctx.deleteMarks },
  });
  throwIfDeleteSkipped(
    createRollbackDelete,
    op.logicalId,
    op.physicalId,
    'while rolling back its CREATE',
    {
      ctx,
      stackName,
      resourceType: op.resourceType,
      provisionedBy: deleteRoutedVia,
      mask,
    }
  );
  const deletedRecord = stateResources[op.logicalId];
  delete stateResources[op.logicalId];
  noteRolledBackCreate(s, op, deletedRecord);
  logger.info(`  Rollback: ${safe(op.logicalId)} deleted successfully`);
  await afterOp?.(op.logicalId);
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
    stackName,
    operation: 'CREATE',
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    ...(deleteProvisionedBy && { provisionedBy: deleteProvisionedBy }),
  });
  return;
}
