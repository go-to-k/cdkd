import { getStackRecords } from '../stack-records-scope.js';
import {
  noteRolledBackCreate,
  replayStackMask,
  settledReadersWhy,
  withReplayDeletePrinting,
} from './replay-scope.js';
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
import { noteKeptForRefusedReaders, revertsRefusedAsInvalid } from './invalid-refusals.js';
import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { markNonRetryable } from '../retryable-errors.js';
import type { ReplayOpScope } from './replay-scope.js';
import type { RollbackExecutorContext } from './types.js';
import { convertDeleteBag } from '../scalar-coerce.js';
import { noteRetainedResource } from '../../provisioning/providers/create-token-ledger.js';
import { deleteWithRollbackRetry } from './replay-retry.js';

/** `replaySingle`'s 'orphan-flag' arm (#4426). */
export async function replayOrphanFlag(s: ReplayOpScope): Promise<void> {
  const { op, stateResources, stackName, ctx, afterOp, logger, mask } = s;
  if (op.changeType === 'CREATE') {
    // --orphan on a CREATE: leave the resource in AWS, drop it from
    // state (it is not part of the pre-deploy baseline).
    //
    // Bound BEFORE the delete, and the ONLY source for both the route
    // and the id below. Route resolution already read the record here
    // (issue #1366, so both orphan triggers resolve `provisionedBy` the
    // same way); the id used to read `op` instead, which made this arm
    // internally inconsistent about which side it trusted.
    //
    // Load-bearing for the id specifically, because `orphan-flag` is NOT
    // reachable-only-past-the-checks the way `orphan-retain` is:
    // `classifyRollbackOp` returns it from a short-circuit ABOVE the
    // CREATE branch, so it skips both `skip-already-done` (no record)
    // and `skip-mismatch` (record id != op id) -- and
    // `orphanLogicalIds` is RAW CLI INPUT, never validated against
    // state. Publishing `op.physicalId` unconditionally therefore
    // asserted "live, still billing" about an id that may be DELETED (a
    // re-run of an already-orphaned op) or STALE (a later attempt moved
    // the id, and the real survivor would be named nowhere). For a
    // name-reusable type a deleted id may by then belong to someone
    // else's resource, which is the worst thing a cleanup pass could be
    // handed.
    const record = stateResources[op.logicalId];
    const orphanFlagProvisionedBy = effectiveProvisionedBy(record, op.provisionedBy);
    s.createRollbackRoute = orphanFlagProvisionedBy;
    // Drops a state row beside the `afterOp` save below and mints NO
    // record, deliberately (issue #2934): `--orphan` is the user saying
    // "leave this one alone" about a rollback stuck on it, not a
    // `DeletionPolicy`, so re-adopting it on the next deploy would
    // contradict the instruction. The two Retain arms are the only
    // minters.
    if (record) getStackRecords()?.ccCreateKeys?.retain(op.logicalId, record);
    delete stateResources[op.logicalId];
    // go-to-k/cdkd#5064: the resource keeps its name in AWS, so the next
    // create of the logical id asks for the next generation's. A re-run that
    // finds no record took nothing back.
    if (record) noteRolledBackCreate(s, op, record);
    // go-to-k/cdkd#4438: the orphaned resource still holds this stack's
    // create token, so the stack's next create of it must not send it again.
    await noteRetainedResource(op.resourceType, op.logicalId);
    logger.info(`  Rollback: Orphaning created resource ${safe(op.logicalId)} (--orphan)`);
    await afterOp?.(op.logicalId);
    // Emit the same rollback event as the DeletionPolicy-orphan path
    // (`orphan-retain`) so `cdkd events` surfaces the orphaned resource
    // consistently regardless of which orphan trigger fired.
    ctx.recordEvent?.({
      eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
      stackName,
      operation: 'CREATE',
      logicalId: op.logicalId,
      resourceType: op.resourceType,
      ...(orphanFlagProvisionedBy && { provisionedBy: orphanFlagProvisionedBy }),
      // The survivor's id, same class as the replacement-rollback retain
      // arms and STRICTLY worse without it: this arm drops the state
      // record too, so with no id here NOTHING anywhere names the
      // resource left running in AWS.
      //
      // Gated on the RECORD, not on `op.physicalId` -- see the binding
      // above. No record means nothing was orphaned (the resource is
      // already gone), and then the honest event is one that claims no
      // survivor at all.
      ...(record?.physicalId && {
        physicalId: record.physicalId,
        // The PROSE is masked (issue #4037); the `physicalId` FIELD is the
        // cleanup datum and stays exact, like the record `state.json`
        // itself holds in the same bucket.
        reason: mask(
          `--orphan left ${op.logicalId} (${op.resourceType}) in AWS as ` +
            `${displayPhysicalId(record.resourceType, record.physicalId)} and dropped it from state; it is live, still billing, ` +
            `and no longer tracked by cdkd.`
        ),
      }),
    });
  } else {
    // --orphan on an UPDATE: leave the resource at its new properties;
    // keep state as-is so it keeps describing AWS truth.
    logger.info(`  Rollback: Leaving ${safe(op.logicalId)} at its new state (--orphan)`);
  }
  return;
}

/** `replaySingle`'s 'orphan-retain' arm (#4426). */
export async function replayOrphanRetain(s: ReplayOpScope): Promise<void> {
  const { op, stateResources, stackName, ctx, result, onOrphan, afterOp, logger, mask } = s;
  // DeletionPolicy Retain on a rolled-back CREATE: orphan instead of
  // delete (the policy says KEEP the resource). `Snapshot` used to
  // land here too — see the module header + issue #1358.
  //
  // Resolved BEFORE the record is dropped: the event reports the
  // resource's effective route (issue #1366), and the record — the
  // authoritative side — is about to go away. The id below reads the
  // SAME binding, so the two halves of this event cannot disagree about
  // which side they trust.
  const record = stateResources[op.logicalId];
  const orphanProvisionedBy = effectiveProvisionedBy(record, op.provisionedBy);
  s.createRollbackRoute = orphanProvisionedBy;
  // Keep what we are about to throw away (issue #2934). cdkd's generated
  // physical names are deterministic, so this resource now holds the
  // exact name the next deploy will ask AWS for — without the record
  // that deploy collides, rolls back, and repeats forever.
  //
  // The RECORD, not a physical id: its `properties` are the failed
  // deploy's resolved TEMPLATE values, which is the shape the diff
  // expects on the old side. Re-adopting from an AWS readback instead
  // would carry keys the template omits (a generated `RoleName`,
  // `BucketName`, ...) and the next diff would read them as removals of
  // create-only properties and REPLACE the resource — destroying the
  // data the adoption exists to preserve.
  //
  // Guarded on `record` because `replayRollback` is idempotent: a replay
  // over an already-reverted segment finds nothing here, and pushing an
  // `undefined` state would mint a record no consumer can act on.
  if (record) {
    getStackRecords()?.ccCreateKeys?.retain(op.logicalId, record);
    const orphaned = { logicalId: op.logicalId, orphanedAt: Date.now(), state: record };
    result.orphaned.push(orphaned);
    // BEFORE the `afterOp` below, which SAVES. Reading `result.orphaned`
    // only after this function returns would let every intermediate save
    // persist the resource's absence with no record of it.
    onOrphan?.(orphaned);
  }
  delete stateResources[op.logicalId];
  noteRolledBackCreate(s, op, record);
  // go-to-k/cdkd#4438: the kept resource still holds this stack's create
  // token, so the stack's next create of it must not send it again.
  await noteRetainedResource(op.resourceType, op.logicalId);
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
    // Same publish as the `--orphan` twin above: the state record is
    // dropped, so this event is the only place the retained resource's
    // id survives.
    //
    // Reads the RECORD, not `op.physicalId`, for a reason that differs
    // from the twin's. This arm IS only reachable past
    // `skip-already-done` / `skip-mismatch`, so its record is present
    // and matching -- the gate is belt-and-braces here. What the record
    // read fixes is the opposite hole: `classifyRollbackOp` only
    // compares the ids when `op.physicalId` is DEFINED, so a journal op
    // carrying none still reaches this arm, and reading `op` there
    // dropped the publish entirely and lost the id the record was
    // holding all along.
    ...(record?.physicalId && {
      physicalId: record.physicalId,
      // Prose masked, field exact: the `--orphan` twin's note.
      reason: mask(
        `DeletionPolicy: Retain left ${op.logicalId} (${op.resourceType}) in AWS as ` +
          `${displayPhysicalId(record.resourceType, record.physicalId)} and dropped it from state; it is live, still billing, and ` +
          `no longer tracked by cdkd.`
      ),
    }),
  });
  return;
}

/** `replaySingle`'s 'delete' / 'delete-with-final-snapshot' arm (#4426). */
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
  // `DeletionPolicy: Snapshot` (issue #1358): snapshot BEFORE the
  // delete. Deliberately ahead of the delete's own call so a refusal /
  // snapshot failure leaves the resource intact (and counts as a
  // failure, keeping the journal for a re-run) rather than deleting
  // the data the policy promised to preserve. `--skip-final-snapshot`
  // is the explicit data-loss opt-out and degrades to a plain delete.
  //
  // The routing layer is resolved ONCE and used for BOTH the snapshot
  // gate and the provider lookup below: the gate's cc-api refusal is
  // only meaningful if it judges the route the delete will actually
  // take, and the delete-of-the-NEW-resource site already resolves it
  // this way (`current.provisionedBy ?? op.provisionedBy`).
  const deleteProvisionedBy = effectiveProvisionedBy(
    stateResources[op.logicalId],
    op.provisionedBy
  );
  // go-to-k/cdkd#4628: the falsy check above stays for every type (the
  // journal recorded no id); a present id must also be addressable. Above the
  // final-snapshot preparation, which names the snapshot after the id.
  // `classifyRollbackOp` reached here with the record naming this same id.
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
  // go-to-k/cdkd#4705: the automatic rollback keeps a created resource another
  // record holds (the create may have adopted it).
  if (await keptForAnotherHolder(s, logger, op, op.physicalId)) return;
  // go-to-k/cdkd#7736, the CREATE twin of #7724's re-adopt guard: a resource
  // whose revert failed in this replay still uses the created one, so deleting
  // it would leave that resource on a copy AWS no longer holds. Nothing is
  // sent: state and the journal keep it (the op fails, so its segment stays),
  // and the re-run that reverts those resources deletes it then.
  const readers = s.readersOnNewCopy?.();
  const holders = readers?.blocking ?? [];
  if (holders.length > 0) {
    const one = holders.length === 1;
    // go-to-k/cdkd#8470: a reader AWS refused as an invalid request gets the
    // same request on a re-run, so the ways out are named, not the re-run.
    const refusedIds = new Set(revertsRefusedAsInvalid(stackName));
    const refused = holders.filter((id) => refusedIds.has(id));
    const onlyRefused = refused.length === holders.length;
    if (onlyRefused) noteKeptForRefusedReaders(stackName, op.logicalId);
    throw markNonRetryable(
      new CdkdError(
        safeMsg`Not deleting created ${shownLogicalId(op.logicalId)} yet: ` +
          safeMsg`${holders.map(shownLogicalId).join(', ')} did not revert and still ${one ? 'uses' : 'use'} it ` +
          safeMsg`(${mask(String(displayPhysicalId(op.resourceType, op.physicalId)))}). ` +
          (onlyRefused
            ? `State and the rollback journal keep it. `
            : `State and the rollback journal keep it; re-running ` +
              `${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} reverts ${one ? 'that resource' : 'them'} first, ` +
              // go-to-k/cdkd#8469: a settled reader (`--orphan`ed, a later
              // attempt's) keeps it on that re-run too.
              ((readers?.settled.length ?? 0) > 0
                ? safeMsg`but ${readers!.settled.map(shownLogicalId).join(', ')}, ${settledReadersWhy(readers!)}, still ${readers!.settled.length === 1 ? 'uses' : 'use'} it: the next ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} decides what it keeps.`
                : 'then deletes it.')) +
          (refused.length > 0 ? refusedReadersWayOut(ctx, refused, onlyRefused) : ''),
        'ROLLBACK_NEW_COPY_IN_USE'
      )
    );
  }
  // go-to-k/cdkd#7724 review: a resource skipped as a later attempt's record
  // still uses it, and no re-run reverts that one: kept, recorded, warned. So
  // is one `--orphan` left at the failed deploy's configuration (#8469).
  const settled = readers?.settled ?? [];
  if (readers !== undefined && settled.length > 0) {
    // Worded by why each reader was settled: a later attempt's record, a
    // revert refused for good over a copy lost before the deploy (#7747), or
    // `--orphan` (#8469).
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
      op.properties
    );
  }
  logger.info(
    `  Rollback: Deleting created resource ${safe(op.logicalId)} (${safe(op.resourceType)})` +
      (takeFinalSnapshot ? ' — DeletionPolicy: Snapshot' : '') +
      // Make the opt-out auditable: without this the line is
      // byte-identical to a plain delete, so neither the log nor
      // `cdkd events` records that a Snapshot-policy resource was
      // destroyed with no snapshot.
      (snapshotPolicy && !takeFinalSnapshot
        ? ' — DeletionPolicy: Snapshot NOT taken (--skip-final-snapshot)'
        : '')
  );
  // Route via the SAME provider the CREATE landed on (#614).
  const { provider, provisionedBy: deleteRoutedVia } = ctx.providerRegistry.getProviderFor({
    resourceType: op.resourceType,
    provisionedBy: deleteProvisionedBy,
  });
  // go-to-k/cdkd#4225: a name a completed revert of this replay has put
  // back on a principal is not removed by this delete.
  const createRollbackClaimed = inlinePolicyWriters.claimedFor(
    op.resourceType,
    op.logicalId,
    stateResources
  );
  // go-to-k/cdkd#4678: `cdkd rollback --remove-protection` reaches a protected
  // resource the rolled-back deploy CREATED and completed. Its identity is this
  // stack's own state record, which `classifyRollbackOp` matched to
  // `op.physicalId` — the trust `cdkd destroy --remove-protection` gives that
  // record, and the one a state-recorded failed CREATE gets under
  // `--revert-failed` (so no live identity read and no foreign-holder scan,
  // which guard a journaled orphan no record holds). A deploy's automatic
  // rollback never sets the flag: a nested child's revert under it never sets
  // it; under `cdkd rollback --remove-protection` the child replay does
  // (go-to-k/cdkd#4703). Each attempt is scoped (`deleteWithRollbackRetry`),
  // so a protection flip's compensation puts the guard back on the last one.
  const removeProtection = ctx.removeProtection === true;
  const physicalId = op.physicalId;
  // go-to-k/cdkd#8038: the journal's bag in its schema's scalar types, a copy
  // under the op's masker bags; the journal stays as written.
  const createdDeleteProps = await convertDeleteBag(
    op.resourceType,
    op.properties,
    [s.secrets, ctx.logOnlyNeedlesFor?.(op.logicalId)],
    stateResources[op.logicalId]
  );
  const deleteCreated = (): ReturnType<typeof provider.delete> =>
    withReplayDeletePrinting(s, () =>
      provider.delete(op.logicalId, physicalId, op.resourceType, createdDeleteProps, {
        expectedRegion: ctx.region,
        maskStackSecretNames: replayStackMask(s), // #6772: printing only
        // go-to-k/cdkd#6770 / #6808: the rolled-back run created it, so the
        // holders the records or journal name are that run's (a membership a
        // failed or unordered op added); any other is refused.
        stackHoldersStillAttached: true,
        ...(removeProtection && { removeProtection: true }),
        ...(createRollbackClaimed && { inlinePolicyClaimed: createRollbackClaimed }),
        ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
        ...(ctx.skipFinalSnapshot === true && { skipFinalSnapshot: true }),
        // Issue #4029: the classified policy, so a Cloud Control-routed
        // RDS delete under `Delete` avoids the registry handler's snapshot.
        deletionPolicy: snapshotPolicy ? 'Snapshot' : 'Delete',
        // Issue #4157. `classifyRollbackOp` reaches this arm only with a
        // record naming `op.physicalId`.
        recordedAttributes: stateResources[op.logicalId]?.attributes,
        recordedCreateOnlyDrops: stateResources[op.logicalId]?.acceptedCreateOnlyDrops,
        // go-to-k/cdkd#4043: where the record holds a NoEcho mask.
        recordedNoEchoLeaves: stateResources[op.logicalId]?.noEchoLeaves,
        // go-to-k/cdkd#6309: a custom resource's Delete payload types.
        recordedTypedPayloadLeaves: stateResources[op.logicalId]?.typedPayloadLeaves,
        recordedCustomResourceStackId: stateResources[op.logicalId]?.customResourceStackId, // #7400
        // go-to-k/cdkd#2007: the op's mask, the failed deploy's bag included.
        maskSecrets: mask,
      })
    );
  // go-to-k/cdkd#7532: retried as the deploy's delete is.
  const createRollbackDelete = await deleteWithRollbackRetry(
    provider,
    deleteCreated,
    op.logicalId,
    { ...s, removeProtection }
  );
  throwIfDeleteSkipped(
    createRollbackDelete,
    op.logicalId,
    op.physicalId,
    'while rolling back its CREATE',
    {
      ctx,
      stackName,
      resourceType: op.resourceType,
      // The layer the delete was routed to; a legacy record names none.
      provisionedBy: deleteRoutedVia,
      mask,
    }
  );
  const deletedRecord = stateResources[op.logicalId];
  delete stateResources[op.logicalId];
  // go-to-k/cdkd#5064: the next create of the logical id asks for a new name,
  // never the one this just-deleted resource held (CloudFormation parity).
  noteRolledBackCreate(s, op, deletedRecord);
  logger.info(`  Rollback: ${safe(op.logicalId)} deleted successfully`);
  await afterOp?.(op.logicalId);
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
    stackName,
    operation: 'CREATE',
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    // The route the delete ACTUALLY took, not the journaled one
    // (issue #1366) — a legacy journal entry can disagree with the
    // state record, and the record is what the delete was routed by.
    ...(deleteProvisionedBy && { provisionedBy: deleteProvisionedBy }),
  });
  return;
}

/**
 * go-to-k/cdkd#8470: the ways out when AWS refused `refused`'s revert as an
 * invalid request, for the created resource they keep: a re-run sends the
 * same request, so it names a deploy forward, or `--orphan` (which keeps the
 * created resource for them, #8469). Inside a nested child's revert no
 * `--orphan` reaches the op, so only the top-level deploy is named.
 */
function refusedReadersWayOut(
  ctx: Pick<RollbackExecutorContext, 'nestedChildRevert' | 'nestedChildStack'>,
  refused: readonly string[],
  onlyRefused: boolean
): string {
  const them = refused.length === 1 ? 'it' : 'them';
  const head =
    safeMsg` AWS refused the revert of ${refused.map(shownLogicalId).join(', ')} as an invalid request, ` +
    `which a re-run sends again${onlyRefused ? ', so re-running the rollback cannot delete it' : ''}: ` +
    safeMsg`fix forward with ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')}`;
  if (ctx.nestedChildRevert === true) return `${head} of the top-level stack.`;
  // The ids are named above; the one pasteable `--orphan` command a refusal
  // carries is `orphanRemedy`'s, and `cdkd rollback` prints it at the end.
  return (
    `${head}, or leave ${them} as the deploy made ${them} with ` +
    `${rerunRollbackPhrase(ctx, proseQuoted(cdkdRemedy('cdkd rollback'), '`'))} --orphan, ` +
    `which keeps this resource for ${them}.`
  );
}
