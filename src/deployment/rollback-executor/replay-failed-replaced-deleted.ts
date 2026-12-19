/**
 * The failed-op replay's two arms for a failed UPDATE whose delete-first
 * replacement removed the old resource before the new one's create failed,
 * split out of `replay-failed.ts` (go-to-k/cdkd#6958) to keep it under the
 * file-size cap.
 *
 * - `skip-failed-replaced-deleted` (go-to-k/cdkd#4604): warned, nothing done.
 * - `recreate-failed-replaced-deleted` (go-to-k/cdkd#6958, any type since
 *   #7340): re-creates the old resource from its journaled record, as
 *   CloudFormation's UPDATE_ROLLBACK does, so the VPC gets its gateway and
 *   the subnet its route table back, and a custom-named resource `--replace`
 *   deleted first returns under its name.
 */
import { convertReplayedScalars } from '../scalar-coerce.js';
import { getStackRecords } from '../stack-records-scope.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { applyDefaultNameForFallback } from '../../provisioning/resource-name.js';
import { acceptedCreateOnlyDropsEvidence } from '../../provisioning/property-coverage.js';
import { nameGenerationOf, withNameGenerationReached } from '../../state/name-generation.js';
import { withoutUnsettledProperties } from '../../state/unsettled-properties.js';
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
import { refuseMaskedReplayBaseline, resolveReplayProps } from './replay-props.js';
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
  type RevisionMoves,
} from './revision-readers.js';

/** What both arms read from `replayFailedOperations`' iteration. */
export interface ReplacedDeletedScope {
  op: FailedOperation;
  stateResources: Record<string, ResourceState>;
  stackName: string;
  ctx: RollbackExecutorContext;
  result: FailedOpReplayResult;
  /** The op's masker (`createOpMasker`). */
  mask: MaskerFn;
  secrets: RecordedSecretValues;
  resolver: ReplayResolvers;
  options: Pick<
    ReplayFailedOperationsOptions,
    'forDestroy' | 'isInterrupted' | 'afterOp' | 'revisionMoves'
  >;
  /**
   * go-to-k/cdkd#7340: what became of the new copy the replacement left (its
   * journaled orphan), which may hold the old resource's name. `none`: no
   * orphan, or this replay deleted it (or found it gone). `pending`: its
   * delete failed or was kept for a re-run. `left`: kept for good (`Retain`,
   * a warned skip).
   */
  newCopy: NewCopyVerdict;
  /** Keeps `op` in the journal for a re-run. */
  keepPending: () => void;
}

/**
 * go-to-k/cdkd#7340: the replacement orphans a failed-op replay deleted (or
 * found gone), read by the failed UPDATE that re-creates their old resource.
 * The verdict itself is `newCopyVerdict`'s.
 */
export class NewCopyTracker {
  private readonly cleared = new Set<FailedOperation>();
  private readonly failedOps: readonly FailedOperation[];
  private readonly pending: ReadonlySet<FailedOperation>;

  constructor(failedOps: readonly FailedOperation[], pending: ReadonlySet<FailedOperation>) {
    this.failedOps = failedOps;
    this.pending = pending;
  }

  /** After each op's arm: a replacement orphan its delete arm settled. */
  noteOutcome(op: FailedOperation, action: FailedOpActionKind, skipped: boolean): void {
    if (deletesNewCopy(action) && isReplacementOrphan(op) && !this.pending.has(op) && !skipped) {
      this.cleared.add(op);
    }
  }

  /**
   * What became of the new copy `op`'s replacement left: the rule the
   * `cdkd rollback` plan predicts with (`plannedNewCopy`, go-to-k/cdkd#7570).
   */
  of(op: FailedOperation): NewCopyVerdict {
    return newCopyVerdict(
      op,
      this.failedOps,
      (s) => this.cleared.has(s),
      (s) => this.pending.has(s)
    );
  }
}

/** The replay's arm for either action. */
export async function replayReplacedDeleted(
  action: 'skip-failed-replaced-deleted' | 'recreate-failed-replaced-deleted',
  s: ReplacedDeletedScope
): Promise<void> {
  // A destroy drops the stack's records, so a re-created link would be
  // recorded nowhere and left in AWS (holding the VPC the destroy deletes
  // next): it takes the skip, whose line says the destroy drops the record.
  if (action === 'skip-failed-replaced-deleted' || s.options.forDestroy === true) {
    skipFailedReplacedDeleted(s);
    return;
  }
  // go-to-k/cdkd#7340: a new copy still there may hold the old name, so the
  // re-create would only collide. One whose delete a re-run retries keeps this
  // op beside it; one kept for good leaves the warned skip.
  if (s.newCopy === 'pending') {
    s.ctx.logger.warn(
      safeMsg`  Rollback: not re-creating ${shownLogicalId(s.op.logicalId)} (${refusalResourceType(s.op.resourceType)}) yet — the new copy its replacement left was not deleted, and may hold its name; re-running the rollback retries both`
    );
    s.keepPending();
    return;
  }
  if (s.newCopy === 'left') {
    skipFailedReplacedDeleted(
      s,
      'the new copy its replacement left is kept, and may hold its name'
    );
    return;
  }
  await recreateFailedReplacedDeleted(s);
}

/** `skip-failed-replaced-deleted`: warned, nothing reverted (go-to-k/cdkd#4604). */
export function skipFailedReplacedDeleted(s: ReplacedDeletedScope, keptNewCopy?: string): void {
  const { op, mask } = s;
  // A delete-first replacement removed the old resource before its create
  // failed. Nothing is reverted (there is nothing to revert onto); the record
  // still names the removed id. Cleared with its orphan like every warned
  // skip: kept alone, a later `--revert-failed` would aim a force-revert at a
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

/**
 * `recreate-failed-replaced-deleted`: re-create the old resource from
 * `op.previousState` through the replay-CREATE context the reverse
 * replacement uses, and record it under its new physical id. A failure
 * throws to the replay's shared catch, which keeps the op for a re-run.
 * `cause` `own-update` (go-to-k/cdkd#8642): an in-place update's own handler
 * removed it (`settleFailedOpRevertError`), so the re-created record keeps no
 * unsettled name: it holds exactly the record's properties.
 */
export async function recreateFailedReplacedDeleted(
  s: ReplacedDeletedScope,
  cause: 'replacement' | 'own-update' = 'replacement'
): Promise<void> {
  const { op, stateResources, ctx, mask, secrets } = s;
  const { logger } = ctx;
  // go-to-k/cdkd#7725: sent (and recorded) with the ids this rollback restored
  // for its dependencies, never the ones the forward deleted.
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
    safeMsg`  Rollback: re-creating ${shownLogicalId(op.logicalId)} (${refusalResourceType(oldType)}): ` +
      (cause === 'own-update'
        ? `the failed update removed it before it failed (AWS reports it gone)`
        : `its replacement deleted the old resource before the new one's create failed`)
  );
  const { provider, provisionedBy } = ctx.providerRegistry.getProviderFor({
    resourceType: oldType,
    provisionedBy: prev.provisionedBy,
  });
  const resolvedPrevProps =
    (await resolveReplayProps(prev.properties, s.resolver, secrets, ctx, op.logicalId, prev)) ?? {};
  // Issue #2274 / go-to-k/cdkd#4043, as the reverse replacement's re-create:
  // a masked value is refused before the create, not sent.
  refuseMarkedNoEchoRecreate(resolvedPrevProps, noEchoLeavesOf(prev), op.logicalId);
  refuseMaskedReplayBaseline(resolvedPrevProps, op.logicalId);
  // go-to-k/cdkd#7340, as the reverse replacement's re-create (#4024): the
  // prefix flag and name generation the OLD resource was created under, which
  // a type rewriting even an explicit name (IAM, ELBv2) derives it from.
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
  // go-to-k/cdkd#3199, as the reverse replacement's re-create: a Cloud
  // Control create gets the name the engine's create sites fill, derived in
  // that scope. A copy, so the recorded bag below never holds it.
  // go-to-k/cdkd#7896: sent in the schema's scalar types; the record keeps its own.
  const sentPrevProps = await convertReplayedScalars(oldType, resolvedPrevProps, [
    secrets,
    ctx.logOnlyNeedlesFor?.(op.logicalId),
  ]);
  const createProps = (): Record<string, unknown> => ({
    ...(provisionedBy === 'cc-api'
      ? applyDefaultNameForFallback(op.logicalId, oldType, sentPrevProps)
      : sentPrevProps),
  });
  // go-to-k/cdkd#7376: a Lambda function this process left Pending.
  await awaitPendingLambdaFunctionsReferencedBy(op.logicalId, oldType, createProps());
  const createResult = await createWithRollbackRetry(
    provider,
    () =>
      inOriginalPrefix(() =>
        withCurrentResourceSecrets(secrets, () =>
          provider.create(
            op.logicalId,
            oldType,
            createProps(),
            replayingStateCreateContext(
              secrets,
              prev.typedPayloadLeaves,
              prev.customResourceStackId
            )
          )
        )
      ),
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
  // go-to-k/cdkd#4434: the create's NoEcho declaration first, as the reverse
  // replacement records it.
  const createDeclaredNoEcho = recordNoEchoAttributeValues(
    createResult,
    secrets,
    resolvedPrevProps
  );
  const {
    observedProperties: _staleObserved,
    // go-to-k/cdkd#7158: the positions name the dropped baseline only.
    observedMaskedLeaves: _staleMaskedLeaves,
    noEchoValueMacs: _staleMacs,
    // go-to-k/cdkd#8171: the key list read after the deleted copy's own write.
    ccReadModelOmittedKeys: _staleReadModelKeys,
    // go-to-k/cdkd#8224: the unset keys of the dropped baseline's read.
    ccUnsetKeysAtCapture: _staleUnsetKeys,
    // go-to-k/cdkd#8456: the late-read paths of the dropped baseline\'s read.
    lateReadPathsUnsetAtCapture: _staleLateReadPaths,
    // go-to-k/cdkd#8255: the other writers' keys that baseline's capture named.
    undeclaredWrittenKeys: _staleWrittenKeys,
    observedCaptureMissed: _staleCaptureMissed, // #8569: the deleted copy's missed read
    ...prevRecord
  } = prev;
  const restoredProperties =
    recordedPropertiesAfterReplayCreate(prevRecord, createResult) ?? prev.properties;
  stateResources[op.logicalId] = withoutVersionAttestation(
    redactRollbackRecord(
      {
        ...withNameGenerationReached(prevRecord, op.logicalId, op.nameGeneration),
        physicalId: createResult.physicalId,
        attributes: createResult.attributes ?? {},
        properties: restoredProperties,
        // A new resource: its evidence is rebuilt for the route it took.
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
  );
  // #8642: a copy made from the record's bag holds it whole; nothing is unsettled.
  if (cause === 'own-update') {
    stateResources[op.logicalId] = withoutUnsettledProperties(stateResources[op.logicalId]!);
  }
  // go-to-k/cdkd#7129, as the reverse replacement's re-create: the new
  // resource's drift baseline, read back as the deploy's CREATE captures it.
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
        // The readback runs in the scope the create above ran in.
        inScope: inOriginalPrefix,
        capture: ctx.captureObservedState,
        publicTokens: new Set([ctx.region, s.stackName]),
        recreated: true,
      }
    );
  }
  logger.info(
    safeMsg`  Rollback: ${shownLogicalId(op.logicalId)} re-created as ${mask(String(displayPhysicalId(oldType, createResult.physicalId)))}`
  );
  // go-to-k/cdkd#7725: its readers move onto the re-created id, before the
  // save that follows, as the completed-op reversal's (#7723).
  noteRecreatedOldMove(s);
  getStackRecords()?.ccCreateKeys?.record(op.logicalId, stateResources[op.logicalId]);
  await s.options.afterOp?.(op.logicalId);
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_SUCCEEDED',
    stackName: s.stackName,
    operation: 'UPDATE',
    logicalId: op.logicalId,
    resourceType: oldType,
    ...(provisionedBy && { provisionedBy }),
  });
}

/** `record` with the moved values of its dependencies replaced (go-to-k/cdkd#7725). */
function withMovedDependencies(
  record: ResourceState,
  moves: RevisionMoves | undefined
): ResourceState {
  if (moves === undefined) return record;
  const properties = withMovedDependencyValues(record, record.properties, moves);
  return properties === record.properties ? record : { ...record, properties };
}

/**
 * go-to-k/cdkd#7725: note the move a re-created old copy made, from the id
 * the forward deleted (`op.physicalId`) to the one its record names now, in
 * the driver's moves map, and name it among the replay's `movedUpstreams`, so
 * the reader sweep (#7723) re-points every reader left on the deleted id. Run
 * after the re-create, and on a re-run that finds the record already moved
 * (the moves live only in memory). Nothing when the id came back unchanged (a
 * name-based id). An id too short to match safely names its readers instead.
 */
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
