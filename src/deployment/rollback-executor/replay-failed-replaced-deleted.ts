import { replayCreateBags } from '../../provisioning/cloud-control/shared-data-lake-settings.js';
import { convertReplayedScalars } from '../scalar-coerce.js';
import { getStackRecords } from '../stack-records-scope.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { applyDefaultNameForFallback } from '../../provisioning/resource-name.js';
import { acceptedCreateOnlyDropsEvidence } from '../../provisioning/property-coverage.js';
import { nameGenerationOf, withNameGenerationReached } from '../../state/name-generation.js';
import {
  leftUnsettledItemsOf,
  withLeftUnsettled,
  withoutUnsettledProperties,
  withUnsettledItems,
  withUnsettledProperties,
} from '../../state/unsettled-properties.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import type { ResourceState } from '../../types/state.js';
import { withoutVersionAttestation } from '../reference-provenance-record.js';
import { withCurrentResourceSecrets } from '../resource-secrets-scope.js';
import { isRecreateRetryableError } from '../retryable-errors.js';
import {
  noEchoLeavesOf,
  recordNoEchoAttributeValues,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import type { MaskerFn } from '../../provisioning/masked-retry-logger.js';
import {
  recordRollbackSkip,
  refusalResourceType,
  replayingStateCreateContext,
  shownLogicalId,
} from './messages.js';
import {
  ABSENT_BASELINE_SKIP_CAUSE,
  replayPrefixScope,
  requireRestorableBaseline,
} from './names.js';
import {
  refuseMaskedReplayBaseline,
  resolveReplayProps,
  withRegeneratedVersions,
} from './replay-props.js';
import { refuseMarkedNoEchoRecreate } from './replay-noecho.js';
import { createWithRollbackRetry, recordedPropertiesAfterReplayCreate } from './replay-retry.js';
import { redactRollbackRecord, type ReplayResolvers } from './replay-secrets.js';
import { withRefreshedObservedBaseline } from './replay-observed-refresh.js';
import type {
  CompletedOperation,
  FailedOperation,
  FailedOpActionKind,
  FailedOpReplayResult,
  RollbackExecutorContext,
} from './types.js';
import { isReplacementOrphan } from './plan.js';
import { deletesNewCopy, newCopyVerdict, type NewCopyVerdict } from './plan/new-copy.js';
import type { ReplayFailedOperationsOptions } from './replay-failed-checks.js';
import { awaitPendingLambdaFunctionsReferencedBy } from '../../provisioning/lambda-pending-functions.js';
import {
  noteReversalMove,
  withMovedDependencyValues,
  noteRecreatedCopy,
  type RevisionMoves,
} from './revision-readers.js';
import { deleteMarkedRecreate } from './replay-reverse-replacement/failures.js';
import { noteRecreatedRecord } from './replay-delete-marks.js';
import { recreatedLinkIdentities } from './recreated-copy-vouch.js';
import { effectiveDeletionPolicy } from '../../provisioning/final-snapshot.js';
import {
  copyIdentityOf,
  readMarker,
  readRecreatedCopy,
  recreatedCopyHeldRefusal,
} from './recreated-copy-read.js';
import {
  completeMarkedCopy,
  recreateMarkerOf,
  refusedForItsMarker,
  removeRecreateMarker,
  warnMarkerLeft,
  withRecreateMarker,
  type CompletedCopy,
  type MarkedCopyScope,
} from './recreate-marker.js';
import { withoutRecreateMarkerTag } from './recreate-marker-tag.js';
import { noteLeftLiveCopy, type MovedIdCleanupQueue } from './replay-moved-id-cleanup.js';
import { createdBeforeFailure } from '../../provisioning/auxiliary-failure.js';
import { currentAttemptGuard } from './attempt-guard.js';

export interface ReplacedDeletedScope {
  op: FailedOperation;
  stateResources: Record<string, ResourceState>;
  stackName: string;
  ctx: RollbackExecutorContext;
  result: FailedOpReplayResult;
  mask: MaskerFn;
  secrets: RecordedSecretValues;
  resolver: ReplayResolvers;
  options: Pick<
    ReplayFailedOperationsOptions,
    'forDestroy' | 'isInterrupted' | 'afterOp' | 'revisionMoves' | 'listedCopies' | 'recordRecreate'
  > & { movedIdCleanups: MovedIdCleanupQueue };
  /**
   * NewCopyVerdict: `none` = no orphan, or deleted/gone; `pending` = delete failed or kept for a
   * re-run; `left` = kept for good.
   */
  newCopy: NewCopyVerdict;
  keepPending: () => void;
}

export class NewCopyTracker {
  private readonly cleared = new Set<FailedOperation>();
  private readonly failedOps: readonly FailedOperation[];
  private readonly pending: ReadonlySet<FailedOperation>;

  constructor(failedOps: readonly FailedOperation[], pending: ReadonlySet<FailedOperation>) {
    this.failedOps = failedOps;
    this.pending = pending;
  }

  noteOutcome(op: FailedOperation, action: FailedOpActionKind, skipped: boolean): void {
    if (deletesNewCopy(action) && isReplacementOrphan(op) && !this.pending.has(op) && !skipped) {
      this.cleared.add(op);
    }
  }

  of(op: FailedOperation): NewCopyVerdict {
    return newCopyVerdict(
      op,
      this.failedOps,
      (s) => this.cleared.has(s),
      (s) => this.pending.has(s)
    );
  }
}

export async function replayReplacedDeleted(
  action: 'skip-failed-replaced-deleted' | 'recreate-failed-replaced-deleted',
  s: ReplacedDeletedScope
): Promise<'restored' | undefined> {
  // A destroy drops the stack's records, so a re-created resource would be left untracked in AWS:
  // skip it.
  if (action === 'skip-failed-replaced-deleted' || s.options.forDestroy === true) {
    skipFailedReplacedDeleted(s);
    return undefined;
  }
  if (s.newCopy === 'pending') {
    s.ctx.logger.warn(
      safeMsg`  Rollback: not re-creating ${shownLogicalId(s.op.logicalId)} (${refusalResourceType(s.op.resourceType)}) yet — the new copy its replacement left was not deleted, and may hold its name; re-running the rollback retries both`
    );
    s.keepPending();
    return undefined;
  }
  if (s.newCopy === 'left') {
    skipFailedReplacedDeleted(
      s,
      'the new copy its replacement left is kept, and may hold its name'
    );
    return undefined;
  }
  const { verdict, identity } = await readRecreatedCopy({
    op: s.op,
    record: Object.hasOwn(s.stateResources, s.op.logicalId)
      ? s.stateResources[s.op.logicalId]
      : undefined,
    ctx: s.ctx,
    secrets: s.secrets,
    isInterrupted: s.options.isInterrupted,
  });
  if (verdict === 'restored') {
    s.ctx.logger.info(
      safeMsg`  Rollback: ${shownLogicalId(s.op.logicalId)} (${refusalResourceType(s.op.previousState?.resourceType ?? s.op.resourceType)}) was already re-created by an earlier rollback: AWS holds the copy its state record names, so it is not created again`
    );
    await removeLeftoverMarker(s);
    return 'restored';
  }
  if (verdict === 'held') throw recreatedCopyHeldRefusal(s);
  await recreateFailedReplacedDeleted(
    s,
    'replacement',
    verdict === 'marked' ? { identity } : undefined
  );
  return undefined;
}

/** A run stopped between its journal stamp and its tag removal leaves the tag on a restored copy. */
export async function removeLeftoverMarker(
  s: Omit<ReplacedDeletedScope, 'newCopy' | 'keepPending'>
): Promise<void> {
  const { op, ctx, secrets, mask } = s;
  const prev = op.previousState;
  if (s.options.forDestroy === true || prev === undefined || op.physicalId === undefined) return;
  const oldType = prev.resourceType;
  const token = recreateMarkerOf(op, oldType, prev.provisionedBy);
  const record = Object.hasOwn(s.stateResources, op.logicalId)
    ? s.stateResources[op.logicalId]
    : undefined;
  if (token === undefined || record?.physicalId !== op.physicalId) return;
  if (record.resourceType !== oldType || s.options.isInterrupted?.() === true) return;
  if (!(await readMarker(s, oldType, op.physicalId, token))) return;
  try {
    const properties =
      (await resolveReplayProps(prev.properties, s.resolver, secrets, ctx, op.logicalId, prev)) ??
      {};
    const desired = await convertReplayedScalars(oldType, properties, [
      secrets,
      ctx.logOnlyNeedlesFor?.(op.logicalId),
    ]);
    const provider = ctx.providerRegistry.getProvider(oldType);
    const physicalId = op.physicalId;
    const inOriginalPrefix = replayPrefixScope(
      {
        resourceType: oldType,
        properties,
        logicalId: op.logicalId,
        physicalId,
        via: prev.provisionedBy ?? 'sdk',
        nameGeneration: nameGenerationOf(prev, op.logicalId),
      },
      ctx.logger,
      mask,
      false
    );
    await inOriginalPrefix(() =>
      removeRecreateMarker(
        {
          op,
          oldType,
          physicalId,
          provider,
          desired,
          prev,
          stackName: s.stackName,
          secrets,
          ctx,
          mask,
          isInterrupted: s.options.isInterrupted,
        },
        token,
        record.attributes
      )
    );
  } catch (error) {
    // The resource is restored: its leftover tag must not fail the op.
    warnMarkerLeft(s, error);
  }
}

export function skipFailedReplacedDeleted(s: ReplacedDeletedScope, keptNewCopy?: string): void {
  const { op, mask } = s;
  // Clear this op with its orphan: kept alone, a later `--revert-failed` would force-revert a
  // resource that is gone.
  s.ctx.logger.warn(
    safeMsg`  Rollback: Skipping failed UPDATE of ${shownLogicalId(op.logicalId)} (${refusalResourceType(op.resourceType)}) — its replacement deleted the old resource ${mask(String(displayPhysicalId(op.previousState?.resourceType ?? op.resourceType, op.physicalId)))} before the new one's create failed, so there is nothing to revert` +
      (keptNewCopy === undefined ? '' : safeMsg` (${keptNewCopy})`) +
      (s.options.forDestroy === true
        ? '; the destroy drops its record with the stack'
        : '; state still records it, and a deploy whose template still replaces it creates it again')
  );
  recordRollbackSkip(
    s,
    op,
    'The failed UPDATE was a replacement that deleted the old resource before its create failed, so there is nothing to revert it onto; state still records the deleted resource.'
  );
}

export async function recreateFailedReplacedDeleted(
  s: ReplacedDeletedScope,
  cause: 'replacement' | 'own-update' | 'schema-update' = 'replacement',
  /** A copy an earlier run made and never recorded: completed instead of created. */
  markedCopy?: { identity: string | undefined }
): Promise<void> {
  const { op, stateResources, ctx, mask, secrets } = s;
  const { logger } = ctx;
  const prev = withMovedDependencies(op.previousState!, s.options.revisionMoves);
  if (
    !requireRestorableBaseline(prev.properties, logger, {
      logicalId: op.logicalId,
      consequence: 're-create the deleted resource with nothing it declared',
      remedy: `Re-run ${proseQuoted(cdkdRemedy('cdkd deploy'), '`')} to create it from the template.`,
      retry: `re-running ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')} retries this op`,
    })
  ) {
    recordRollbackSkip(s, op, ABSENT_BASELINE_SKIP_CAUSE);
    return;
  }
  const oldType = prev.resourceType;
  logger.info(
    markedCopy !== undefined
      ? safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} (${refusalResourceType(oldType)}) was already re-created by an earlier rollback that stopped before recording it: AWS holds the copy with this rollback's own tag, so it is recorded and not created again`
      : safeMsg`  Rollback: re-creating ${shownLogicalId(op.logicalId)} (${refusalResourceType(oldType)}): ` +
          (cause === 'own-update'
            ? `the failed update removed it before it failed (AWS reports it gone)`
            : cause === 'schema-update'
              ? `it is gone from AWS, which deletes a resolver when a schema change removes its field`
              : `its replacement deleted the old resource before the new one's create failed`)
  );
  const resolvedPrevProps =
    (await resolveReplayProps(prev.properties, s.resolver, secrets, ctx, op.logicalId, prev)) ?? {};
  const { provider, provisionedBy } = ctx.providerRegistry.getProviderFor({
    resourceType: oldType,
    provisionedBy: prev.provisionedBy,
    ...replayCreateBags(oldType, resolvedPrevProps),
  });
  refuseMarkedNoEchoRecreate(resolvedPrevProps, noEchoLeavesOf(prev), op.logicalId);
  refuseMaskedReplayBaseline(resolvedPrevProps, op.logicalId);
  // Use the prefix flag and name generation the OLD resource was created under; some types derive
  // even explicit names from it.
  const inOriginalPrefix = replayPrefixScope(
    {
      resourceType: oldType,
      properties: resolvedPrevProps,
      logicalId: op.logicalId,
      physicalId: prev.physicalId,
      via: provisionedBy,
      nameGeneration: nameGenerationOf(prev, op.logicalId),
    },
    logger,
    mask,
    true
  );
  // Fill the fallback name and scalar types on a copy sent to the create; the recorded properties
  // stay as they were.
  const sentPrevProps = await convertReplayedScalars(oldType, resolvedPrevProps, [
    secrets,
    ctx.logOnlyNeedlesFor?.(op.logicalId),
  ]);
  const createProps = (): Record<string, unknown> => ({
    ...(provisionedBy === 'cc-api'
      ? applyDefaultNameForFallback(op.logicalId, oldType, sentPrevProps)
      : sentPrevProps),
  });
  const token = cause === 'replacement' ? recreateMarkerOf(op, oldType, provisionedBy) : undefined;
  let markedProps =
    token === undefined ? undefined : withRecreateMarker(oldType, ctx.region, sentPrevProps, token);
  const markedScope = (physicalId: string): MarkedCopyScope => ({
    op,
    oldType,
    physicalId,
    provider,
    desired: sentPrevProps,
    prev,
    stackName: s.stackName,
    secrets,
    ctx,
    mask,
    isInterrupted: s.options.isInterrupted,
  });
  // The re-create takes the id its record and readers name.
  await currentAttemptGuard()?.admit({
    logicalId: op.logicalId,
    physicalId: op.physicalId,
    resourceType: oldType,
    kind: 'create',
    properties: [prev.properties],
  });
  await awaitPendingLambdaFunctionsReferencedBy(op.logicalId, oldType, createProps());
  let createResult: CompletedCopy;
  try {
    createResult =
      markedCopy !== undefined
        ? await inOriginalPrefix(() =>
            completeMarkedCopy(markedScope(prev.physicalId), markedCopy.identity)
          )
        : await createWithRollbackRetry(
            provider,
            async () => {
              const sendCreate = (
                properties: Record<string, unknown>
              ): ReturnType<typeof provider.create> =>
                inOriginalPrefix(() =>
                  withCurrentResourceSecrets(secrets, () =>
                    provider.create(
                      op.logicalId,
                      oldType,
                      properties,
                      replayingStateCreateContext(
                        secrets,
                        prev.typedPayloadLeaves,
                        prev.customResourceStackId,
                        prev.observedProperties
                      )
                    )
                  )
                );
              if (markedProps === undefined) return await sendCreate(createProps());
              try {
                return await sendCreate({ ...markedProps });
              } catch (error) {
                if (!refusedForItsMarker(error, op.logicalId, oldType)) throw error;
                // Refused again without the tag, the next attempt carries it once more.
                const untagged = await sendCreate(createProps());
                markedProps = undefined;
                return untagged;
              }
            },
            op.logicalId,
            logger,
            s.options.isInterrupted,
            mask,
            {
              isRetryable: isRecreateRetryableError,
              interruptedMessage: 'Rollback interrupted while re-creating the deleted old resource',
              resourceType: oldType,
            }
          );
  } catch (createError) {
    // A key the failed create made is kept or deleted by its policy, never left unrecorded.
    if (oldType === 'AWS::IAM::AccessKey') {
      await deleteMarkedRecreate(createError, {
        op,
        oldType,
        provider,
        properties: prev.properties,
        deletionPolicy: effectiveDeletionPolicy(oldType, prev.deletionPolicy, prev.properties),
        stateResources,
        region: ctx.region,
        logger,
        mask,
        isInterrupted: s.options.isInterrupted,
        ctx,
        secrets,
        movedIdCleanups: s.options.movedIdCleanups,
      });
    } else {
      // Rethrown, the op stays journaled; what the create made stays live with no record.
      const madeId = createdBeforeFailure(createError, op.logicalId, oldType);
      if (madeId !== undefined) {
        noteLeftLiveCopy(
          s.options.movedIdCleanups,
          op.logicalId,
          { ...prev, physicalId: madeId },
          'unrecorded'
        );
      }
    }
    throw createError;
  }
  const createDeclaredNoEcho = recordNoEchoAttributeValues(
    createResult,
    secrets,
    resolvedPrevProps
  );
  const {
    observedProperties: _staleObserved,
    observedMaskedLeaves: _staleMaskedLeaves,
    noEchoValueMacs: _staleMacs,
    ccReadModelOmittedKeys: _staleReadModelKeys,
    ccUnsetKeysAtCapture: _staleUnsetKeys,
    acceptedRemovedKeys: _staleAcceptedRemovals,
    unreadKeysAtCapture: _staleUnreadKeys,
    lateReadPathsUnsetAtCapture: _staleLateReadPaths,
    undeclaredWrittenKeys: _staleWrittenKeys,
    observedCaptureMissed: _staleCaptureMissed,
    ...prevRecord
  } = prev;
  const sentProperties =
    recordedPropertiesAfterReplayCreate(prevRecord, createResult) ?? prev.properties;
  const restoredProperties =
    token === undefined || markedProps === undefined
      ? sentProperties
      : withoutRecreateMarkerTag(sentProperties, token, prev.properties);
  stateResources[op.logicalId] = withRegeneratedVersions(
    withoutVersionAttestation(
      redactRollbackRecord(
        {
          ...withNameGenerationReached(prevRecord, op.logicalId, op.nameGeneration),
          physicalId: createResult.physicalId,
          attributes: createResult.attributes ?? {},
          properties: restoredProperties,
          // The create can leave a recorded Cloud Control route.
          ...(prev.provisionedBy && provisionedBy && { provisionedBy }),
          acceptedCreateOnlyDrops: acceptedCreateOnlyDropsEvidence(
            restoredProperties,
            oldType,
            provisionedBy
          ),
        },
        secrets,
        new Set([ctx.region, s.stackName]),
        prevRecord.properties,
        prevRecord.attributes
      )
    ),
    s.resolver,
    secrets,
    ctx.region
  );

  if (cause === 'own-update') {
    stateResources[op.logicalId] = withoutUnsettledProperties(stateResources[op.logicalId]!);
  }
  const left = withLeftUnsettled([], createResult);
  const leftItems = leftUnsettledItemsOf(createResult);
  if (left.length > 0 || leftItems.size > 0) {
    stateResources[op.logicalId] = withUnsettledItems(
      withUnsettledProperties(stateResources[op.logicalId]!, left),
      leftItems
    );
  }
  if (createDeclaredNoEcho === undefined) {
    stateResources[op.logicalId] = await withRefreshedObservedBaseline(
      stateResources[op.logicalId]!,
      {
        provider,
        routedTo: provisionedBy,
        op: { logicalId: op.logicalId, resourceType: oldType },
        desiredProps: resolvedPrevProps,
        restored: stateResources[op.logicalId]!,
        stateResources,
        secrets,
        noEcho: { substituted: [] },
        mask,
        logger,
        inScope: inOriginalPrefix,
        capture: ctx.captureObservedState,
        otherStacks: ctx.otherStacks,
        publicTokens: new Set([ctx.region, s.stackName]),
        recreated: true,
        recreateToken: markedProps === undefined ? undefined : token,
      }
    );
  }
  if (markedCopy === undefined) {
    logger.info(
      safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} re-created as ${mask(String(displayPhysicalId(oldType, createResult.physicalId)))}`
    );
  }
  if (s.options.revisionMoves !== undefined) {
    noteRecreatedCopy(
      s.options.revisionMoves,
      stateResources,
      {
        logicalId: op.logicalId,
        fromId: op.previousState?.physicalId,
        createdId: createResult.physicalId,
        replacedId: op.physicalId,
        ...recreatedLinkIdentities(
          op.previousState?.resourceType ?? op.resourceType,
          createResult,
          op.previousState
        ),
      },
      [...(s.options.listedCopies?.() ?? []), ...(ctx.supersededResources ?? [])]
        .map((entry) => entry?.state?.physicalId)
        .filter((id): id is string => typeof id === 'string')
    );
  }
  // Must run before the save that follows, so readers move onto the re-created id.
  noteRecreatedOldMove(s);
  const sameId = createResult.physicalId === op.physicalId;
  noteRecreatedRecord(ctx.deleteMarks, op.logicalId, sameId ? undefined : { op, result: s.result });
  getStackRecords()?.ccCreateKeys?.record(op.logicalId, stateResources[op.logicalId]);
  await s.options.afterOp?.(op.logicalId);
  // Under its old id only the journal's stamp tells a re-run the copy is restored; it follows the
  // save, so a stamped op always has a record naming the copy's attributes.
  let stamped: boolean | undefined;
  if (sameId && cause === 'replacement') {
    stamped = await s.options.recordRecreate?.(op, createResult.physicalId);
    // A stamp held only in memory rides the driver's next rewrite of the segment, or the op leaves.
    if (stamped === true || op.recreatedPhysicalId === createResult.physicalId) {
      noteRecreatedRecord(ctx.deleteMarks, op.logicalId, { op, result: s.result });
    }
  }
  if (token !== undefined && markedProps !== undefined) {
    const scope = markedScope(createResult.physicalId);
    const attributes = stateResources[op.logicalId]?.attributes;
    // The tag stays while it can be the copy's only proof: no stamp in the journal, and no pair of
    // identities, the deleted copy's and the saved one, for a re-run to tell the copies apart.
    const provenWithoutTag =
      s.options.recordRecreate === undefined ||
      !sameId ||
      stamped === true ||
      (op.recreatedPhysicalId === createResult.physicalId &&
        op.forwardCopyLeft === false &&
        copyIdentityOf(oldType, prev.attributes) !== undefined &&
        copyIdentityOf(oldType, attributes) !== undefined);
    if (provenWithoutTag) {
      await inOriginalPrefix(() => removeRecreateMarker(scope, token, attributes));
    } else {
      warnMarkerLeft(s);
    }
  }
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
    stackName: s.stackName,
    operation: 'UPDATE',
    logicalId: op.logicalId,
    resourceType: oldType,
    ...(provisionedBy && { provisionedBy }),
  });
}

function withMovedDependencies(
  record: ResourceState,
  moves: RevisionMoves | undefined
): ResourceState {
  if (moves === undefined) return record;
  const properties = withMovedDependencyValues(record, record.properties, moves);
  return properties === record.properties ? record : { ...record, properties };
}

export function noteRecreatedOldMove(
  s: Pick<ReplacedDeletedScope, 'op' | 'stateResources' | 'ctx' | 'result' | 'stackName'> & {
    options: Pick<ReplayFailedOperationsOptions, 'revisionMoves'>;
  }
): void {
  const { op, stateResources } = s;
  const moves = s.options.revisionMoves;
  const prev = op.previousState;
  if (moves === undefined || prev === undefined) return;
  const after = Object.hasOwn(stateResources, op.logicalId)
    ? stateResources[op.logicalId]
    : undefined;
  if (typeof after?.physicalId !== 'string' || after.physicalId === op.physicalId) return;
  const reversal: CompletedOperation = {
    logicalId: op.logicalId,
    changeType: 'UPDATE',
    resourceType: prev.resourceType,
    physicalId: after.physicalId,
    previousState: prev,
  };
  const moved = noteReversalMove(moves, reversal, stateResources, undefined);
  if (moved === 'unmatchable') {
    const readers = Object.entries(stateResources)
      .filter(
        ([id, record]) =>
          id !== op.logicalId &&
          Array.isArray(record?.dependencies) &&
          record.dependencies.includes(op.logicalId)
      )
      .map(([id]) => id)
      .sort();
    if (readers.length > 0) {
      s.ctx.logger.warn(
        safeMsg`Rollback re-created ${shownLogicalId(op.logicalId)} under a new physical id that cannot be matched safely in its readers' records, so ${readers.map(shownLogicalId).join(', ')} may still reference the copy it replaced. Run ${proseQuoted(cdkdRemedy('cdkd deploy', s.stackName))} to move them to the current one.`
      );
    }
  }
  if (moved !== 'none' && moves.has(op.logicalId)) {
    s.ctx.logger.debug(
      safeMsg`  Rollback: ${shownLogicalId(op.logicalId)}'s readers move onto the copy re-created under a new id`
    );
    const upstreams = (s.result.movedUpstreams ??= []);
    if (!upstreams.includes(op.logicalId)) upstreams.push(op.logicalId);
  }
}
