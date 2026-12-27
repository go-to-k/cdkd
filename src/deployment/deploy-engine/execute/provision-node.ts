import {
  builtAs,
  provenAttributeMove,
  unreadVersions,
} from '../../secret-redaction/masked-sources.js';
import { noteSentVerdict } from '../sent-verdicts.js';
import { readVersionsToCompare } from '../../intrinsic-resolver/getatt/rebuild-masked.js';
import { valueAtCoordinate } from '../../secret-redaction.js';
import { withAddedMasksListed } from '../../secret-redaction/derived-secret-leaves.js';
import {
  maskedPropertyFingerprint,
  maskedPropertyFingerprintsOf,
} from '../../masked-property-fingerprints.js';
import type { JournaledSecretMove } from '../../rollback-executor/secret-moves.js';
import { buildResolverContext, maskedInputSources } from '../resolver-context.js';
import { withOutputVersionsRead } from '../../reference-provenance-record.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../../secret-redaction/nested-stack/parameter-tables.js';
import { runAgainForOwed } from '../../secret-resends.js';
import { dropReadersOfARewrite, noteOwedReaders } from '../owed-readers.js';
import { forwardUnsettledField } from '../../../state/unsettled-properties.js';
import { markReaderStarted } from '../../rollback-executor/started-credential-readers.js';
import { awaitCreationSignals, refuseUnservedSignalWait } from '../signal-receiver-run.js';
import { replaceDeadIdentity } from '../../recorded-identity-attributes.js';
import {
  currentNameGeneration,
  getCurrentStackInstanceId,
} from '../../../provisioning/resource-name.js';
import { timePhase } from '../../../utils/phase-timings.js';
import { deepEqual } from '../../rollback-executor/plan/classify.js';
import { type ResourceChange, type ResourceState } from '../../../types/state.js';
import { DagExecutor } from '../../dag-executor.js';
import { recordAfterMovedFailure } from '../../../provisioning/cloud-control/moved-identifier.js';
import { extractTemplateAttributes } from '../record-shape.js';
import type { CompletedOperation } from '../../rollback-executor/types.js';
import type { FailedOperation } from '../../rollback-executor.js';
import {
  isRefusedBeforeApplying,
  isRefusedByAws,
  nestedStackOwes,
  markRefusedBeforeApplying,
  noteChildProgress,
} from '../../prior-attempt-scope.js';
import { isInterruptedWaitError } from '../../../provisioning/interrupt-watch.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { isReplacementNameRefusal } from '../name-collision.js';
import { abandonedRequestOf } from '../../../provisioning/wait-abandoned.js';
import {
  createdBeforeFailure,
  createdResourceIdentityBeforeFailure,
} from '../../../provisioning/auxiliary-failure.js';
import {
  CreatedResourceSink,
  collectCreatedResources,
} from '../../../provisioning/created-resource-sink.js';
import { provisionResource } from '../provision.js';
import {
  type DeferredReadinessScope,
  currentDeferredReadinessScope,
  withDeferredReadinessScope,
} from '../../../provisioning/deferred-readiness.js';
import { maskForResource } from '../masking.js';
import { withNameGenerationReached } from '../../../state/name-generation.js';
import {
  deadlineFiredFor,
  journalOrphanIdentity,
  journaledOrphanPolicy,
  recordUnsettledMarks,
  NO_REPLACEMENT_ORPHAN_TYPES,
  replacementOrphanOpFor,
} from './helpers.js';
import type { DeployRun } from './run.js';
import { enqueueReadersOfInPlaceReplacement } from './fallback-replaced-readers.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { journaledUpdatePolicy } from '../update-policy.js';
import { withoutVersionAttestation } from '../../reference-provenance-record.js';
import { failureToDiagnose } from '../../diagnosis/target.js';
import { nameTakenCreateFields } from './name-taken-create.js';
import { createOnlyCredentialAttributesOf } from '../../../provisioning/create-only-credential-attributes.js';
import {
  credentialReadsOf,
  templateReadsCredentialOf,
  outputsReadingCredentialOf,
} from '../../credential-reads.js';

export async function provisionCreateUpdateNode(
  run: DeployRun,
  createUpdateExecutor: DagExecutor<ResourceChange>,
  enqueueLostChildren: (executor: DagExecutor<ResourceChange>) => void,
  node: { id: string; data: ResourceChange }
): Promise<void> {
  const {
    engine,
    template,
    currentState,
    stackName,
    parameterValues,
    conditions,
    progress,
    newResources,
    actualCounts,
    completedOperations,
    failedOperations,
    reportedCreatesToSettle,
    phaseScope,
    saveStateAfterResource,
    startedUpdates,
    settledUpdates,
    inFlightWrites,
  } = run;
  const logicalId = node.id;
  const change = node.data;

  // A rollback that cannot read the pinned version sends the current one, so this record must not
  // attest a version.
  const previousState = currentState.resources[logicalId]
    ? withoutVersionAttestation({ ...currentState.resources[logicalId] })
    : undefined;
  const recordedProperties = { properties: { ...previousState?.properties } };
  /** The update masks an older record in place; only a listed mask is put back by a rollback. */
  const journaledPrevious = (): ResourceState | undefined =>
    previousState && withAddedMasksListed(recordedProperties, previousState);

  if (change.changeType === 'UPDATE') startedUpdates.add(logicalId);
  let settle!: (ok: boolean) => void;
  const settled = new Promise<boolean>((resolve) => {
    settle = resolve;
  });
  inFlightWrites.set(logicalId, {
    write: {
      logicalId,
      resourceType: change.resourceType,
      properties: () => engine.attemptedResolvedProps.get(logicalId),
      settled,
    },
    settle,
  });
  // Settle on every exit, or a twin waiting on this write hangs.
  let succeeded = false;
  const createdSink = new CreatedResourceSink(logicalId, change.resourceType);
  const parentScope = currentDeferredReadinessScope();
  const readinessScope: DeferredReadinessScope = {
    logicalId,
    resourceType: change.resourceType,
    deferred: new Map(),
    awaitUpstreamReadinessRaw: async () => {
      await awaitUpstreamWaits(run, logicalId);
      await parentScope?.awaitUpstreamReadinessRaw();
    },
    awaitUpstreamReadiness: async () => {
      try {
        await readinessScope.awaitUpstreamReadinessRaw();
      } catch (error) {
        throw notInvokedError(run, logicalId, change.resourceType, error);
      }
    },
    awaitDeferredResource: (physicalId, reason) => {
      const owner = engine.deferredReadiness.logicalIdOf(physicalId);
      return owner === undefined ? undefined : engine.deferredReadiness.awaitReady(owner, reason);
    },
    // Not the parent stack's failure: a child that stopped for it would skip its own rollback.
    stoppedBy: () => {
      // Stopping a re-create on a sibling's failure would leave neither the old nor the new one.
      if (engine.replacementRun.oldDeletedBeforeCreate.has(logicalId)) {
        return engine.userInterrupted ? 'user' : undefined;
      }
      return engine.interrupted ? (engine.interruptCause ?? 'user') : undefined;
    },
  };
  run.inFlightCreatedSinks.set(logicalId, createdSink);
  markRotationsThisOpReads(run, logicalId);
  const signalWaitStart = Date.now();
  const physicalIdBefore = newResources[logicalId]?.physicalId;
  const recordsBefore = { ...newResources };
  try {
    try {
      refuseUnservedSignalWait(engine, logicalId, change, template);
      await timePhase(
        phaseScope,
        `resource ${change.changeType.toLowerCase()}`,
        () =>
          collectCreatedResources(createdSink, () =>
            withDeferredReadinessScope(readinessScope, () =>
              provisionResource(
                engine,
                logicalId,
                change,
                newResources,
                stackName,
                template,
                parameterValues,
                conditions,
                actualCounts,
                progress
              )
            )
          ),
        `${logicalId} ${change.resourceType}`
      );
      settledUpdates.add(logicalId);
      for (const readers of engine.noEchoRun.readersToSend.values()) readers.delete(logicalId);
      const replaced = physicalIdBefore !== newResources[logicalId]?.physicalId;
      const before = Object.hasOwn(engine.healBaseline, logicalId)
        ? engine.healBaseline[logicalId]
        : undefined;
      if (change.resourceType === NESTED_STACK_RESOURCE_TYPE && newResources[logicalId]) {
        newResources[logicalId] = withOutputVersionsRead(
          newResources[logicalId],
          engine.secretsRun.perResourceSecrets.get(logicalId)
        );
      }
      const now = newResources[logicalId];
      if (before !== undefined && now !== undefined) {
        const secrets = engine.secretsRun.perResourceSecrets.get(logicalId) ?? new Map();
        const read =
          template !== undefined &&
          Object.values({ ...template.Resources, ...template.Outputs }).some((item) =>
            engine.templateParser.extractReferences(item).has(logicalId)
          );
        if (read) {
          await readVersionsToCompare(
            engine.resolver,
            unreadVersions(before, 'attributes', (path, source) =>
              builtAs(source, valueAtCoordinate({ ...now.attributes }, path.slice(1)), secrets)
            ),
            buildResolverContext(
              engine.resolverContextDeps(),
              { template, resources: newResources },
              stackName
            )
          );
        }
        engine.secretsRun.attributeMoves.set(logicalId, (attribute) =>
          provenAttributeMove(before, now, attribute, secrets)
        );
      }
      if (before === undefined && now !== undefined) {
        // Its readers were built from a resource that the state no longer names.
        // `cdkd orphan` drops the dependency from their records too.
        const readBefore = Object.keys(engine.healBaseline).some((id) => {
          const reader = Object.hasOwn(template?.Resources ?? {}, id)
            ? template!.Resources[id]
            : undefined;
          return (
            reader !== undefined && engine.templateParser.extractReferences(reader).has(logicalId)
          );
        });
        if (readBefore) {
          noteSentVerdict(engine, logicalId, new Map(), true);
          engine.secretsRun.attributeMoves.set(logicalId, () => 'unknown');
        }
      }
      noteOwedReaders(engine, logicalId, change, replaced, newResources, template, conditions);
      if (!replaced)
        await dropReadersOfARewrite(engine, logicalId, newResources, template, conditions, () =>
          maskedInputSources(
            engine.resolverContextDeps(),
            template,
            newResources,
            conditions,
            stackName
          )
        );
      succeeded = true;
    } finally {
      inFlightWrites.delete(logicalId);
      run.inFlightCreatedSinks.delete(logicalId);
      settle(succeeded);
    }
  } catch (provisionError) {
    engine.interrupted = true;
    engine.interruptCause ??= 'sibling-failure';
    // Must run before any later save, so a sibling's save persists what this update left
    // unsettled.
    const refusedByAws =
      change.changeType === 'UPDATE' &&
      !engine.unsettledMarks.get(logicalId)?.size &&
      isRefusedByAws(provisionError, logicalId);
    if (refusedByAws) engine.secretsRun.refusedByAws.add(logicalId);
    else if (
      change.changeType === 'UPDATE' &&
      engine.secretsRun.sentVerdicts.get(logicalId)?.keys.size !== 0
    ) {
      engine.secretsRun.updateInDoubt = true;
    }
    if (change.changeType === 'UPDATE') recordUnsettledMarks(engine, newResources, logicalId);
    if (nestedStackOwes(provisionError) && newResources[logicalId] !== undefined) {
      newResources[logicalId] = runAgainForOwed(newResources[logicalId]!);
    }
    if (change.changeType === 'UPDATE' && newResources[logicalId] !== undefined) {
      newResources[logicalId] = recordAfterMovedFailure(
        newResources[logicalId]!,
        provisionError,
        logicalId,
        engine.attemptedResolvedProps.get(logicalId)
      );
    }
    // A CREATE refused before applying with no physical id is not journaled: the resource there
    // may be another owner's.
    const refused = isRefusedBeforeApplying(provisionError, logicalId);
    const attemptedGeneration =
      change.changeType === 'UPDATE' &&
      !refused &&
      !isReplacementNameRefusal(provisionError, logicalId)
        ? engine.replacementRun.attemptedNameGeneration.get(logicalId)
        : undefined;
    const statePhysicalId = newResources[logicalId]?.physicalId ?? previousState?.physicalId;
    if (refused && change.changeType === 'CREATE' && statePhysicalId === undefined) {
      throw provisionError;
    }
    // Only the provider's mark proves the create made it; ProvisioningError.physicalId may name a
    // resource it never made.
    const markedCreatedId = createdBeforeFailure(provisionError, logicalId, change.resourceType);
    const createdId =
      change.changeType === 'CREATE' && statePhysicalId === undefined ? markedCreatedId : undefined;
    const heldRecord = newResources[logicalId] ?? previousState;
    const replaced =
      change.changeType === 'UPDATE' &&
      !NO_REPLACEMENT_ORPHAN_TYPES.has(change.resourceType) &&
      statePhysicalId !== undefined &&
      statePhysicalId !== '' &&
      heldRecord?.physicalId === statePhysicalId
        ? heldRecord
        : undefined;
    const replacementCreatedId = replaced ? markedCreatedId : undefined;
    const orphanedBy =
      replaced !== undefined &&
      replacementCreatedId !== undefined &&
      replacementCreatedId !== replaced.physicalId
        ? { record: replaced, createdId: replacementCreatedId }
        : undefined;
    const abandoned =
      change.changeType === 'CREATE' && statePhysicalId === undefined && createdId === undefined
        ? abandonedRequestOf(provisionError)
        : undefined;
    // The journal parser rejects any other token shape, and an unreadable journal loses every
    // entry.
    const pendingRequest =
      abandoned?.operation === 'CREATE' && /^[-A-Za-z0-9+/=]{1,128}$/.test(abandoned.requestToken)
        ? { requestToken: abandoned.requestToken, abandonedAt: Date.now() }
        : undefined;
    const failedOp: FailedOperation = {
      logicalId,
      changeType: change.changeType as 'CREATE' | 'UPDATE',
      resourceType: change.resourceType,
      provisionedBy:
        createdId !== undefined
          ? 'sdk'
          : pendingRequest !== undefined
            ? 'cc-api'
            : (newResources[logicalId]?.provisionedBy ?? previousState?.provisionedBy),
      ...(pendingRequest !== undefined && {
        pendingCloudControlRequest: pendingRequest,
        deletionPolicy: journaledOrphanPolicy(
          extractTemplateAttributes(template, logicalId).deletionPolicy
        ),
      }),
      ...(previousState && { previousState: journaledPrevious()! }),
      physicalId: createdId ?? statePhysicalId,
      ...(createdId !== undefined && {
        physicalIdRecoveredFromError: true,
        deletionPolicy: journaledOrphanPolicy(
          extractTemplateAttributes(template, logicalId).deletionPolicy
        ),
      }),
      // Recorded on the UPDATE itself: the old resource is gone even when the create made nothing,
      // which replacementOrphaned cannot say.
      ...(change.changeType === 'UPDATE' &&
        engine.replacementRun.oldDeletedBeforeCreate.has(logicalId) && {
          oldDeletedBeforeCreate: true,
        }),
      ...(change.changeType === 'UPDATE' && engine.replacementRun.updateAttemptFields(logicalId)),
      ...(attemptedGeneration !== undefined && {
        nameGeneration: attemptedGeneration,
      }),
      ...(change.changeType === 'CREATE' &&
        getCurrentStackInstanceId() !== undefined && {
          nameGeneration: currentNameGeneration(logicalId) ?? 0,
        }),
      ...(orphanedBy !== undefined && {
        replacementOrphaned: engine.replacementRun.oldDeletedBeforeCreate.has(logicalId)
          ? ('delete-first' as const)
          : ('create-first' as const),
      }),
      ...secretMovesField(engine, logicalId, change, previousState),
      ...(refusedByAws && { refusedByAws }),
      ...(!refused && {
        attemptedProperties: engine.attemptedResolvedProps.get(logicalId),
      }),
      ...(change.changeType === 'CREATE' &&
        nameTakenCreateFields({
          error: provisionError,
          logicalId,
          resourceType: change.resourceType,
          recordsNoResource:
            statePhysicalId === undefined &&
            createdId === undefined &&
            pendingRequest === undefined,
          attemptedProperties: engine.attemptedResolvedProps.get(logicalId),
          resources: newResources,
          isUnsettled: (id) =>
            inFlightWrites.has(id) ||
            engine.unsettledMarks.has(id) ||
            (startedUpdates.has(id) && !settledUpdates.has(id)),
        })),
      ...journaledUpdatePolicyField(
        change.changeType,
        engine.options.updatePolicy,
        template,
        logicalId,
        engine.resolvedUpdatePolicies.get(logicalId)
      ),
    };
    failedOperations.push(failedOp);
    engine.secretsRun.previousGenerationIds.add(logicalId);
    const toDiagnose = failureToDiagnose(provisionError);
    if (toDiagnose !== undefined && !refused && !isInterruptedWaitError(provisionError)) {
      run.failuresToDiagnose.push(toDiagnose);
    }
    noteChildProgress(stackName, 'recorded');
    // After delete-first, the dead identity id would block deleting a same-name resource the
    // failed create made.
    const deadRecord = newResources[logicalId];
    if (
      change.changeType === 'UPDATE' &&
      engine.replacementRun.oldDeletedBeforeCreate.has(logicalId) &&
      deadRecord !== undefined
    ) {
      const attributes = replaceDeadIdentity(
        deadRecord.resourceType,
        deadRecord.attributes,
        previousState?.attributes,
        markedCreatedId === deadRecord.physicalId
          ? createdResourceIdentityBeforeFailure(provisionError, logicalId, change.resourceType)
          : undefined
      );
      if (attributes !== deadRecord.attributes) {
        newResources[logicalId] = { ...deadRecord, ...(attributes && { attributes }) };
      }
    }
    const heldNow = newResources[logicalId];
    if (attemptedGeneration !== undefined && heldNow !== undefined) {
      newResources[logicalId] = withNameGenerationReached(heldNow, logicalId, attemptedGeneration);
    }
    let replacementOrphanOp: FailedOperation | undefined;
    if (orphanedBy !== undefined) {
      replacementOrphanOp = replacementOrphanOpFor(
        engine,
        template,
        logicalId,
        change.resourceType,
        orphanedBy.record,
        orphanedBy.createdId,
        refused
      );
      failedOperations.push(replacementOrphanOp);
      noteChildProgress(stackName, 'recorded');
    }
    const abandonedReplacementToken =
      replaced !== undefined && replacementCreatedId === undefined
        ? engine.replacementRun.abandonedReplacementCreates.get(logicalId)
        : undefined;
    if (abandonedReplacementToken !== undefined && replaced !== undefined) {
      failedOperations.push(
        pendingReplacementOpFor(
          engine,
          template,
          logicalId,
          change.resourceType,
          replaced,
          abandonedReplacementToken,
          refused,
          attemptedGeneration
        )
      );
      noteChildProgress(stackName, 'recorded');
    }
    // The provider report is read at save time, not here: the abandoned call may still report or
    // retract.
    if (
      markedCreatedId === undefined &&
      ((change.changeType === 'CREATE' && statePhysicalId === undefined) ||
        replaced !== undefined) &&
      deadlineFiredFor(provisionError, logicalId)
    ) {
      reportedCreatesToSettle.push({
        sink: createdSink,
        failedOp,
        ...(replaced !== undefined && { replaced }),
        refused,
      });
    }
    const orphanOp = createdId !== undefined ? failedOp : replacementOrphanOp;
    if (orphanOp !== undefined) {
      await journalOrphanIdentity(
        engine,
        orphanOp,
        createdResourceIdentityBeforeFailure(provisionError, logicalId, change.resourceType)
      );
    }
    throw provisionError;
  }

  noteChildProgress(stackName, 'recorded');
  const completedOp: (typeof completedOperations)[number] = {
    logicalId,
    changeType: change.changeType as 'CREATE' | 'UPDATE',
    resourceType: change.resourceType,
    provisionedBy: newResources[logicalId]?.provisionedBy ?? previousState?.provisionedBy,
    previousState: journaledPrevious(),
    physicalId: newResources[logicalId]?.physicalId,
    properties: newResources[logicalId]?.properties,
    // Set on every UPDATE, false included: an absent field means an old journal and triggers the
    // legacy inference.
    ...(change.changeType === 'UPDATE' && {
      oldResourceRetained: engine.replacementRun.retainedOldOnReplacement.has(logicalId),
      oldDeletedBeforeCreate: engine.replacementRun.oldDeletedBeforeCreate.has(logicalId),
    }),
    ...(change.changeType === 'UPDATE' &&
      engine.replacementRun.cfnUpdatesInPlace.has(logicalId) && { cfnUpdatesInPlace: true }),
    ...(change.changeType === 'UPDATE' &&
      engine.replacementRun.replacedOldMaySurvive.has(logicalId) && {
        oldResourceMaySurvive: engine.replacementRun.replacedOldMaySurvive.get(logicalId),
      }),
    ...(change.changeType === 'UPDATE' &&
      engine.replacementRun.replacedOldMaySurvive.get(logicalId) === 'deferred' &&
      engine.replacementRun.replacedOldIdentity.has(logicalId) && {
        oldResourceIdentity: engine.replacementRun.replacedOldIdentity.get(logicalId),
      }),
    ...(change.changeType === 'UPDATE' &&
      engine.replacementRun.updateWasReplaced.has(logicalId) && {
        wasReplaced: engine.replacementRun.updateWasReplaced.get(logicalId),
      }),
    ...(change.changeType === 'UPDATE' &&
      engine.replacementRun.updateWasReplaced.get(logicalId) !== true &&
      forwardUnsettledField(engine.attemptedResolvedProps.get(logicalId), newResources[logicalId])),
    ...(change.changeType === 'UPDATE' &&
      engine.replacementRun.oldIdLeftForCleanup.has(logicalId) && {
        oldPhysicalIdLeftForCleanup: true as const,
      }),
    ...journaledUpdatePolicyField(
      change.changeType,
      engine.options.updatePolicy,
      template,
      logicalId,
      engine.resolvedUpdatePolicies.get(logicalId)
    ),
    // Set on every UPDATE with a previous record: absent means an old journal.
    ...(change.changeType === 'UPDATE' &&
      previousState !== undefined && {
        previousResourceType: previousState.resourceType,
      }),
    ...secretMovesField(engine, logicalId, change, previousState),
    ...(change.changeType === 'UPDATE' &&
      engine.replacementRun.attemptedNameGeneration.has(logicalId) &&
      newResources[logicalId]?.nameGeneration !== undefined && {
        nameGeneration: newResources[logicalId]!.nameGeneration,
      }),
  };
  completedOperations.push(completedOp);
  // A rotation's rollback keeps the new copy when any later op of a reader started.
  const evaluation = { conditions, parameters: parameterValues };
  if (
    change.changeType === 'UPDATE' &&
    previousState !== undefined &&
    completedOp.physicalId !== previousState.physicalId &&
    createOnlyCredentialAttributesOf(change.resourceType).length > 0
  ) {
    const outputReads = outputsReadingCredentialOf(template, logicalId, evaluation);
    if (outputReads.length > 0) completedOp.newCredentialOutputReads = outputReads;
    completedOp.readersPresent =
      outputReads.length > 0 ||
      templateReadsCredentialOf(template, logicalId, evaluation) ||
      Object.entries(currentState.resources).some(
        ([id, record]) => id !== logicalId && record.dependencies?.includes(logicalId) === true
      );
    completedOp.readerStarted = false;
    engine.replacementRun.rotatedCredentialProducers.set(logicalId, completedOp);
  }

  engine.deferredReadiness.record(
    logicalId,
    change.resourceType,
    change.changeType as 'CREATE' | 'UPDATE',
    readinessScope.deferred
  );
  // The successor's record rides this save; until then the marker names the replaced one.
  if (change.changeType === 'UPDATE') engine.replacementRun.deleteMarking.settle(logicalId, true);
  // An update found to send nothing leaves the records as they are: the save would only cost time.
  const sent = engine.secretsRun.sentVerdicts.get(logicalId)?.sent !== false;
  if (sent || recordsChanged(recordsBefore, newResources)) saveStateAfterResource(logicalId);
  if (engine.replacementRun.recreatedUnderSameId.has(logicalId))
    enqueueLostChildren(createUpdateExecutor);
  // Must run before this node completes, so no reader of the replaced resource has started.
  if (engine.replacementRun.replacedFromInPlaceRow.has(logicalId))
    await enqueueReadersOfInPlaceReplacement(run, createUpdateExecutor, logicalId);
  const created =
    change.changeType === 'CREATE' || newResources[logicalId]?.physicalId !== physicalIdBefore;
  await awaitCreationSignals(engine, logicalId, signalWaitStart, created);
}

function secretMovesField(
  engine: DeployRun['engine'],
  logicalId: string,
  change: ResourceChange,
  previous: ResourceState | undefined
): Pick<CompletedOperation, 'secretMoves'> {
  const written = engine.secretsRun.writtenMoves.get(logicalId);
  if (change.changeType !== 'UPDATE' || written === undefined) return {};
  const verdict = engine.secretsRun.sentVerdicts.get(logicalId);
  const fingerprints = maskedPropertyFingerprintsOf(previous ?? {});
  const template = engine.secretsRun.perResourceTemplateProps.get(logicalId) ?? {};
  const secretMoves: Record<string, JournaledSecretMove> = {};
  for (const [key, move] of verdict?.sent === true ? verdict.keys : []) {
    // The record in memory may still show a text the journal masks: its write drops what it shows.
    if (move === 'same') continue;
    secretMoves[key] = move === 'moved' ? 'producer' : 'unknown';
  }
  for (const key of written) {
    // The two records show it only where the property's own text differs.
    const shown =
      !Object.hasOwn(template, key) ||
      fingerprints.get(key) !== maskedPropertyFingerprint(template[key]);
    if (shown || secretMoves[key] !== 'producer') secretMoves[key] = 'written';
  }
  return { secretMoves };
}

function journaledUpdatePolicyField(
  changeType: string,
  updatePolicyOption: boolean | undefined,
  template: CloudFormationTemplate | undefined,
  logicalId: string,
  resolved: Record<string, unknown> | undefined
): { updatePolicy?: Record<string, unknown> } {
  if (changeType !== 'UPDATE') return {};
  const updatePolicy = journaledUpdatePolicy(
    updatePolicyOption,
    template?.Resources?.[logicalId],
    resolved
  );
  return updatePolicy !== undefined ? { updatePolicy } : {};
}

/**
 * Before the op sends: marks each rotation it may read (any, when its reads are unknown). The mark
 * rides the op's own journal write, and no later filter of the reader's entry loses it.
 */
function markRotationsThisOpReads(run: DeployRun, logicalId: string): void {
  const rotated = run.engine.replacementRun.rotatedCredentialProducers;
  if (rotated.size === 0 || rotated.has(logicalId)) return;
  const reads = credentialReadsOf(run.template, logicalId, {
    conditions: run.conditions,
    parameters: run.parameterValues,
  });
  const producers = new Set(
    reads === undefined
      ? rotated.keys()
      : reads.map((read) => read.producer).filter((p) => rotated.has(p))
  );
  if (producers.size > 0) markReaderStarted([...rotated.values()], logicalId, producers);
}

export async function awaitUpstreamDeferredReadiness(
  run: DeployRun,
  logicalId: string,
  resourceType: string
): Promise<void> {
  try {
    await awaitUpstreamWaits(run, logicalId);
  } catch (error) {
    throw notInvokedError(run, logicalId, resourceType, error);
  }
}

async function awaitUpstreamWaits(run: DeployRun, logicalId: string): Promise<void> {
  const { engine } = run;
  if (engine.deferredReadiness.isEmpty) return;
  const upstream = engine.dagBuilder.getAllDependencies(run.dag, logicalId);
  await engine.deferredReadiness.awaitAll(
    upstream,
    `custom resource ${logicalId} is invoked after it`
  );
}

function notInvokedError(
  run: DeployRun,
  logicalId: string,
  resourceType: string,
  error: unknown
): unknown {
  if (isInterruptedWaitError(error)) return error;
  const { engine } = run;
  const upstreamId = (error as { logicalId?: unknown } | undefined)?.logicalId;
  const text = `${logicalId} was not invoked: ${describeAwsFailure(error).summary}`;
  return markNonRetryable(
    markRefusedBeforeApplying(
      new ProvisioningError(
        maskForResource(
          engine.secretsRun,
          logicalId,
          typeof upstreamId === 'string'
            ? maskForResource(engine.secretsRun, upstreamId, text)
            : text
        ),
        resourceType,
        logicalId,
        undefined,
        error instanceof Error ? error : undefined
      )
    )
  );
}

export function pendingReplacementOpFor(
  engine: DeployRun['engine'],
  template: CloudFormationTemplate,
  logicalId: string,
  resourceType: string,
  record: ResourceState,
  requestToken: string,
  refused: boolean,
  nameGeneration: number | undefined
): FailedOperation {
  return {
    logicalId,
    changeType: 'CREATE',
    resourceType,
    provisionedBy: 'cc-api',
    pendingCloudControlRequest: { requestToken, abandonedAt: Date.now() },
    pendingReplacementOf: {
      physicalId: record.physicalId,
      resourceType: record.resourceType,
      ...(engine.replacementRun.oldDeletedBeforeCreate.has(logicalId) && {
        deleted: true as const,
      }),
    },
    deletionPolicy: journaledOrphanPolicy(
      extractTemplateAttributes(template, logicalId).deletionPolicy
    ),
    ...(nameGeneration !== undefined && { nameGeneration }),
    ...(!refused && {
      attemptedProperties: engine.attemptedResolvedProps.get(logicalId),
    }),
  };
}

function recordsChanged(
  before: Readonly<Record<string, ResourceState>>,
  now: Readonly<Record<string, ResourceState>>
): boolean {
  const ids = Object.keys(now);
  return (
    ids.length !== Object.keys(before).length ||
    ids.some((id) => now[id] !== before[id] && !deepEqual(now[id], before[id]))
  );
}
