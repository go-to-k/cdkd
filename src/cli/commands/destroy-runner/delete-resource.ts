import { leavingSharedIds } from '../../../deployment/same-id-holder.js';
import { owedDeleteContext } from '../../../state/unsettled-properties.js';
import { describeAwsFailure, safeStringify } from '../../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';
import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { readsNoEchoDeleteValues } from '../../../deployment/noecho-delete-reresolution.js';
import { formatResourceLine } from '../../../utils/resource-line.js';
import { deleteMinTimeoutMs } from '../../../deployment/own-delete-deadline.js';
import type { DeleteContext } from '../../../provisioning/region-check.js';
import {
  deleteIndeterminateGuards,
  deleteLeftInPlace,
  deleteSkipReason,
  deleteSkipRetryNeedsDependencies,
  UNSPECIFIED_SKIP_REASON,
} from '../../../deployment/delete-outcome.js';
import {
  collectNestedChildUnaddressed,
  type NestedChildUnaddressedSlot,
} from '../../../provisioning/nested-stack-context.js';
import { getLiveRenderer } from '../../../utils/live-renderer.js';
import { AwsClients } from '../../../utils/aws-clients.js';
import {
  ATOMIC_FINAL_SNAPSHOT_TYPES,
  PRE_DELETE_SNAPSHOT_TYPES,
  buildFinalSnapshotIdentifier,
  ccRoutedFinalSnapshotIdentifier,
  createPreDeleteFinalSnapshot,
  effectiveDeletionPolicy,
  unsupportedFinalSnapshotError,
} from '../../../provisioning/final-snapshot.js';
import type { RetainedResource } from '../../../state/s3-state-backend.js';
import { keptForRetainedRecord } from '../../../deployment/retained-readoption.js';
import { keptRecordRow } from '../../../deployment/retained-copy-identity.js';
import {
  resolvedPerTypeResourceTimeoutMs,
  resolvedResourceTimeoutMs,
  resolvedResourceWarnAfterMs,
} from '../../../provisioning/resource-timeout-registry.js';
import { withOptionalResourceDeadline } from '../../../deployment/optional-resource-deadline.js';
import { defaultOrBareDeadlineMs } from '../../../provisioning/slow-cc-operation-timeouts.js';
import { shouldRetainResource, type ResourceState, type StackState } from '../../../types/state.js';
import type { ResourceDeleteResult } from '../../../types/resource.js';
import { extractDeploymentEventError } from '../../../types/deployment-events.js';
import {
  enclosingDeadlineExpired,
  formatWarnElapsed,
  sleepUntil,
} from '../../../deployment/resource-deadline.js';
import {
  recordedProvenanceOf,
  recordedReferenceRegions,
} from '../../../deployment/reference-provenance-record.js';
import { trimsOfValue } from '../../../deployment/trimmed-references.js';
import {
  isCcHandlerThrottlingError,
  isRetryableDeleteFailure,
  retryClassificationText,
} from '../../../deployment/retryable-errors.js';
import { recordedPrincipalLists } from '../../../provisioning/iam-policy-targets.js';
import { runDeleteAttempt } from '../../../provisioning/providers/deletion-protection-compensation.js';
import {
  DEFAULT_RESOURCE_WARN_AFTER_MS,
  DEFAULT_RESOURCE_TIMEOUT_MS,
} from '../../../deployment/deploy-engine.js';
import { ProvisioningError, ResourceTimeoutError } from '../../../utils/error-handler.js';
import { isAlreadyDeletedFailure } from '../../../deployment/already-deleted.js';
import { markNotGone } from '../../../provisioning/not-gone.js';
import {
  destroyStackRecordsView,
  withStackRecords,
} from '../../../deployment/stack-records-scope.js';
import { createUnionSecretMasker } from '../../../deployment/secret-redaction.js';
import { boundPrintingBags } from '../../../deployment/resource-secrets-scope.js';
import { convertDeleteBag } from '../../../deployment/scalar-coerce.js';
import type { DestroyPrintingBags } from './under-lock-steps.js';
import type { DestroyRunnerContext, DestroyRunnerResult, DestroyLogger } from './types.js';
import { NESTED_STACK_TYPE, maskedSnapshotLogger, recordDestroyEvent } from './helpers.js';
import { protectionRefusalHint } from './protection-refusal-hint.js';
import { keepRetainedNestedChild } from '../../../deployment/retained-nested-child.js';
import type { HeldStackLock } from '../stack-lock-guard.js';
import { isMarkedNotGone } from '../../../provisioning/not-gone.js';
import type { DeleteProgress } from './unsettled-marker.js';
import { deleteRetryBudget, sleepUntilOrInterrupted } from './delete-retry.js';

export interface DeleteResourceFrame {
  lock: HeldStackLock;
  state: StackState;
  ctx: DestroyRunnerContext;
  stackName: string;
  logger: DestroyLogger;
  result: DestroyRunnerResult;
  renderer: ReturnType<typeof getLiveRenderer>;
  blockedBy: Map<string, string>;
  blockedIds: string[];
  blockDependenciesOf: (logicalId: string, reason: string) => void;
  retainedForReadoption: RetainedResource[];
  startRetainedEarlierRead: () => void;
  skippedStateTargets: Set<string>;
  failedStateTargets: Set<string>;
  stateTargetFor: (logicalId: string, resourceType: string) => string;
  guardIndeterminateTargets: Set<string>;
  remainingResources: Record<string, ResourceState>;
  persistStateAfterDelete: (logicalId: string) => void;
  printingBagOf: DestroyPrintingBags;
  destroyProviderRegistry: DestroyRunnerContext['providerRegistry'];
  destroyAwsClients: AwsClients | undefined;
  secretPrincipalRegions: string[] | undefined;
  secretPrincipalRegionsIncomplete: boolean;
  deleteProgress: DeleteProgress;
}

export async function deleteStackResource(
  {
    lock,
    state,
    ctx,
    stackName,
    logger,
    result,
    renderer,
    blockedBy,
    blockedIds,
    blockDependenciesOf,
    retainedForReadoption,
    startRetainedEarlierRead,
    skippedStateTargets,
    failedStateTargets,
    stateTargetFor,
    guardIndeterminateTargets,
    remainingResources,
    persistStateAfterDelete,
    printingBagOf,
    destroyProviderRegistry,
    destroyAwsClients,
    secretPrincipalRegions,
    secretPrincipalRegionsIncomplete,
    deleteProgress,
  }: DeleteResourceFrame,
  logicalId: string,
  stackRegion: string
): Promise<void> {
  // Only not-yet-dispatched deletes bail on interrupt; in-flight ones run to completion.
  if (lock.interrupted) return;

  const resource = state.resources[logicalId];
  if (!resource) {
    logger.warn(`Resource ${displaySafe(logicalId)} not found in state, skipping`);
    return;
  }

  // A blocked resource is not even retained: that would drop a record a re-run may still need.
  const blockReason = blockedBy.get(logicalId);
  if (blockReason !== undefined) {
    logger.info(
      safeMsg`  ${formatResourceLine('skipped', logicalId, resource.resourceType, `not deleted (${blockReason})`)}`
    );
    result.blockedCount++;
    blockedIds.push(logicalId);
    recordDestroyEvent(ctx.eventRecorder, {
      eventType: 'RESOURCE_SKIPPED',
      stackName,
      operation: 'DELETE',
      logicalId,
      resourceType: resource.resourceType,
      ...(resource.provisionedBy && { provisionedBy: resource.provisionedBy }),
      ...(resource.physicalId && { physicalId: resource.physicalId }),
      reason: blockReason,
    });
    return;
  }

  if (shouldRetainResource(resource.deletionPolicy)) {
    if (resource.resourceType === NESTED_STACK_TYPE) {
      try {
        await keepRetainedNestedChild(resource.resourceType, logicalId);
      } catch (error) {
        logger.error(safeMsg`  ✗ Failed to keep ${displaySafe(logicalId)}:`, safeStringify(error));
        result.errorCount++;
        failedStateTargets.add(stateTargetFor(logicalId, resource.resourceType));
        blockDependenciesOf(logicalId, `${logicalId} depends on it and its keep failed`);
        recordDestroyEvent(ctx.eventRecorder, {
          eventType: 'RESOURCE_FAILED',
          stackName,
          operation: 'DELETE',
          logicalId,
          resourceType: resource.resourceType,
          error: extractDeploymentEventError(error),
        });
        return;
      }
      // Its child records moved: a kept row whose state survives this destroy would point at none.
      delete remainingResources[logicalId];
      persistStateAfterDelete(logicalId);
    }
    // Mask the physical id explicitly: the sink skips short needles, and a secret-derived name can
    // be one.
    const keptAs =
      typeof resource.physicalId === 'string' && resource.physicalId !== ''
        ? safeMsg` as ${createUnionSecretMasker(boundPrintingBags())(String(displayPhysicalId(resource.resourceType, resource.physicalId)))}`
        : '';
    logger.info(
      `  ⊘ ${displaySafe(logicalId)} (${displaySafe(resource.resourceType)}) retained${keptAs} — DeletionPolicy: ${displaySafe(resource.deletionPolicy)}`
    );
    result.retainedCount++;
    if (keptForRetainedRecord(resource)) {
      retainedForReadoption.push(keptRecordRow(logicalId, resource));
      startRetainedEarlierRead();
    }
    recordDestroyEvent(ctx.eventRecorder, {
      eventType: 'RESOURCE_RETAINED',
      stackName,
      operation: 'DELETE',
      logicalId,
      resourceType: resource.resourceType,
      ...(resource.provisionedBy && { provisionedBy: resource.provisionedBy }),
    });
    return;
  }

  // Never call a provider without a physical id: its NotFound reads as already deleted. Nested
  // stack delete ignores the id.
  if (
    resource.resourceType !== NESTED_STACK_TYPE &&
    (typeof resource.physicalId !== 'string' || resource.physicalId.trim() === '')
  ) {
    const skipReason = 'state record has no physical id';
    logger.warn(
      `Resource ${displaySafe(logicalId)} (${displaySafe(resource.resourceType)}) has no ` +
        `non-empty string 'physicalId' in its state record, so cdkd cannot address it in ` +
        `AWS and did not try to delete it. Repairing the record in state.json and re-running ` +
        `helps; the record is kept.`
    );
    logger.info(
      `  ${formatResourceLine('skipped', logicalId, resource.resourceType, `skipped (${skipReason})`)}`
    );
    result.skippedCount++;
    skippedStateTargets.add(stateTargetFor(logicalId, resource.resourceType));
    recordDestroyEvent(ctx.eventRecorder, {
      eventType: 'RESOURCE_SKIPPED',
      stackName,
      operation: 'DELETE',
      logicalId,
      resourceType: resource.resourceType,
      ...(resource.provisionedBy && { provisionedBy: resource.provisionedBy }),
      reason: skipReason,
    });
    return;
  }

  const baseLabel = `Deleting ${logicalId} (${resource.resourceType})`;
  deleteProgress.inFlight.add(logicalId);
  renderer.addTask(logicalId, baseLabel);
  const resourceStartedAt = Date.now();
  // Such a delete is neither already gone nor still running in AWS.
  let refusedInAws = false;
  const childSlot: NestedChildUnaddressedSlot = {};
  const noteHeldChild = (target: string): void => {
    if (childSlot.last?.holdsBlocked === true) {
      (result.heldChildTargets ??= []).push(target);
    }
  };
  recordDestroyEvent(ctx.eventRecorder, {
    eventType: 'RESOURCE_STARTED',
    stackName,
    operation: 'DELETE',
    logicalId,
    resourceType: resource.resourceType,
    ...(resource.provisionedBy && { provisionedBy: resource.provisionedBy }),
  });
  try {
    let finalSnapshotIdentifier: string | undefined;
    const policy = effectiveDeletionPolicy(
      resource.resourceType,
      resource.deletionPolicy,
      resource.properties
    );
    if (policy === 'Snapshot' && ctx.skipFinalSnapshot !== true) {
      if (
        ATOMIC_FINAL_SNAPSHOT_TYPES.has(resource.resourceType) &&
        resource.provisionedBy !== 'cc-api'
      ) {
        finalSnapshotIdentifier = buildFinalSnapshotIdentifier(
          resource.physicalId,
          resource.resourceType
        );
      } else if (ATOMIC_FINAL_SNAPSHOT_TYPES.has(resource.resourceType)) {
        finalSnapshotIdentifier = await ccRoutedFinalSnapshotIdentifier({
          resourceType: resource.resourceType,
          logicalId,
          physicalId: resource.physicalId,
          region: stackRegion,
          logger,
          skipFlagHint: '--skip-final-snapshot',
          mask: createUnionSecretMasker([printingBagOf(logicalId)]),
          properties: resource.properties,
        });
      } else if (PRE_DELETE_SNAPSHOT_TYPES.has(resource.resourceType)) {
        await createPreDeleteFinalSnapshot(
          resource.resourceType,
          resource.physicalId,
          logicalId,
          destroyAwsClients ?? ctx.baseAwsClients,
          maskedSnapshotLogger(logger, createUnionSecretMasker([printingBagOf(logicalId)])),
          {
            attemptStartedAt: resourceStartedAt,
            recorded: {
              recordedAttributes: resource.attributes,
              ...(ctx.stackDestroy === true && { stackDestroy: true }),
            },
          }
        );
      } else {
        throw unsupportedFinalSnapshotError(
          logicalId,
          resource.resourceType,
          '--skip-final-snapshot'
        );
      }
    }

    const { provider } = destroyProviderRegistry.getProviderFor({
      resourceType: resource.resourceType,
      provisionedBy: resource.provisionedBy,
    });

    const handOffContext: DeleteContext = {
      ...(ctx.removeProtection === true && { removeProtection: true }),
      ...(finalSnapshotIdentifier !== undefined && { finalSnapshotIdentifier }),
      deletionPolicy: policy ?? 'Delete',
      ...(ctx.skipFinalSnapshot === true && { skipFinalSnapshot: true }),
    };
    const providerMinTimeoutMs = deleteMinTimeoutMs({
      providerRegistry: destroyProviderRegistry,
      provider,
      resourceType: resource.resourceType,
      provisionedBy: resource.provisionedBy,
      context: handOffContext,
    });
    // A deploy that removes a nested stack passes neither limit through the context.
    const warnAfterMs =
      ctx.resourceWarnAfterByType?.[resource.resourceType] ??
      ctx.resourceWarnAfterMs ??
      resolvedResourceWarnAfterMs(resource.resourceType) ??
      DEFAULT_RESOURCE_WARN_AFTER_MS;
    const perTypeMs =
      ctx.resourceTimeoutByType?.[resource.resourceType] ??
      resolvedPerTypeResourceTimeoutMs(resource.resourceType);
    const explicitMs = ctx.resourceTimeoutMs ?? resolvedResourceTimeoutMs(resource.resourceType);
    const timeoutMs =
      perTypeMs ??
      defaultOrBareDeadlineMs({
        resourceType: resource.resourceType,
        operation: 'DELETE',
        explicitMs,
        defaultMs: DEFAULT_RESOURCE_TIMEOUT_MS,
        providerMinMs: providerMinTimeoutMs,
      });

    let deleteResult: ResourceDeleteResult | undefined;
    let childLeftInAws = 0;
    const recordedRegions =
      secretPrincipalRegions !== undefined ? recordedReferenceRegions(resource) : undefined;
    const recordedTrims =
      secretPrincipalRegions !== undefined
        ? trimsOfValue(recordedPrincipalLists(resource), '/properties', (token) =>
            recordedProvenanceOf(resource, token)
          )
        : undefined;
    const secretPrincipalOptIn =
      secretPrincipalRegions !== undefined
        ? {
            importedProducerRegions: secretPrincipalRegions,
            ...(secretPrincipalRegionsIncomplete && { producerRegionsIncomplete: true }),
            retryMemo: { detached: new Set<string>() },
            ...(recordedRegions !== undefined && { recordedRegions }),
            ...(recordedTrims !== undefined && { recordedTrims }),
          }
        : undefined;

    await withOptionalResourceDeadline(
      async () => {
        const retryBudget = deleteRetryBudget({
          retries: provider.disableOuterRetry !== true,
          interrupted: () => lock.interrupted,
        });
        // NoEcho values are re-resolved inside the deadline (may call SSM/STS) and are never
        // persisted or logged.
        const noEchoDeleteValues = readsNoEchoDeleteValues(resource.resourceType)
          ? await ctx.noEchoReresolver?.valuesFor(logicalId, resource)
          : undefined;
        const deleteProperties = await convertDeleteBag(
          resource.resourceType,
          resource.properties,
          [printingBagOf(logicalId)],
          resource
        );
        let lastDeleteError: unknown;
        for (let attempt = 1; ; attempt++) {
          const sent = retryBudget.nextAttempt();
          const isFinal = (error: unknown): boolean => sent.judge(error).final;
          try {
            const { value: outcome, unaddressed } = await runDeleteAttempt(isFinal, () =>
              collectNestedChildUnaddressed(
                () =>
                  withStackRecords(destroyStackRecordsView(state.resources), () =>
                    leavingSharedIds(provider, resource).delete(
                      logicalId,
                      resource.physicalId,
                      resource.resourceType,
                      deleteProperties,
                      {
                        ...(state.region !== undefined && { expectedRegion: state.region }),
                        ...(ctx.removeProtection === true && { removeProtection: true }),
                        ...(finalSnapshotIdentifier !== undefined && {
                          finalSnapshotIdentifier,
                        }),
                        deletionPolicy: policy ?? 'Delete',
                        ...(ctx.skipFinalSnapshot === true && { skipFinalSnapshot: true }),
                        ...(secretPrincipalOptIn !== undefined && {
                          resolveSecretDerivedPrincipals: secretPrincipalOptIn,
                        }),
                        recordedAttributes: resource.attributes,
                        recordedCreateOnlyDrops: resource.acceptedCreateOnlyDrops,
                        recordedNoEchoLeaves: resource.noEchoLeaves,
                        recordedTypedPayloadLeaves: resource.typedPayloadLeaves,
                        recordedCustomResourceStackId: resource.customResourceStackId,
                        ...owedDeleteContext(resource),
                        ...(noEchoDeleteValues !== undefined && { noEchoDeleteValues }),
                        ...(ctx.noEchoReresolver !== undefined && {
                          noEchoReresolver: ctx.noEchoReresolver,
                        }),
                        ...(ctx.stackDestroy === true && { stackDestroy: true }),
                        maskSecrets: createUnionSecretMasker([printingBagOf(logicalId)]),
                        maskStackSecretNames: printingBagOf.stackMaskerFor([
                          printingBagOf(logicalId),
                        ]),
                      }
                    )
                  ),
                childSlot
              )
            );
            // Assign inside the loop: the outcome must be that of the attempt that succeeded.
            deleteResult = outcome ?? undefined;
            childLeftInAws = unaddressed?.deleteSkipped ?? 0;
            lastDeleteError = null;
            break;
          } catch (retryError) {
            lastDeleteError = retryError;
            // Classify on chain text (providers may redact messages) and never log it;
            // non-retryable marks override the throttle match.
            const classify = retryClassificationText(retryError);
            const isRetryable = isRetryableDeleteFailure(retryError, classify);
            if (!isRetryable) break;
            // A promised attempt puts back the guard `--remove-protection` turned off, if refused.
            const owed = sent.asked() && ctx.removeProtection === true;
            const verdict = sent.judge(retryError);
            // A throttle inside a Cloud Control handler may have acted on part of the delete.
            const mayStillRun = !verdict.stillThere || isCcHandlerThrottlingError(retryError);
            if (verdict.final) {
              refusedInAws = verdict.stillThere;
              if (verdict.outOfTime) {
                // Mark not-gone: a deadline stop must never read as "already deleted", whatever
                // the message names.
                if (mayStillRun) lastDeleteError = markNotGone(retryError);
                logger.warn(
                  safeMsg`  ${logicalId}: not retrying its delete - the next attempt would start after its --resource-timeout`
                );
              }
              break;
            }
            logger.debug(
              `  ⏳ Retrying delete ${displaySafe(logicalId)} in ${verdict.delayMs / 1000}s (attempt ${attempt} ${verdict.throttled ? 'was throttled' : 'was refused'})`
            );
            const stopsOnInterrupt = verdict.throttled && !owed;
            if (stopsOnInterrupt) {
              await sleepUntilOrInterrupted(verdict.endMs, () => lock.interrupted);
            } else {
              await sleepUntil(verdict.endMs);
            }
            if (!owed && (enclosingDeadlineExpired() || (stopsOnInterrupt && lock.interrupted))) {
              if (mayStillRun && enclosingDeadlineExpired())
                lastDeleteError = markNotGone(retryError);
              refusedInAws = verdict.stillThere;
              break;
            }
          }
        }
        if (lastDeleteError) throw lastDeleteError;
      },
      {
        warnAfterMs,
        timeoutMs,
        onWarn: (elapsedMs) => {
          const elapsed = formatWarnElapsed(elapsedMs);
          renderer.updateTaskLabel(
            logicalId,
            `${baseLabel} [taking longer than expected, ${elapsed}+]`
          );
          renderer.printAbove(() => {
            logger.warn(
              `${displaySafe(logicalId)} (${displaySafe(resource.resourceType)}) has been deleting for ${elapsed} — still waiting`
            );
          });
        },
        isDefault: perTypeMs === undefined && explicitMs === undefined,
        onTimeout: (elapsedMs, limitMs) =>
          new ResourceTimeoutError(
            logicalId,
            resource.resourceType,
            stackRegion,
            elapsedMs,
            'DELETE',
            limitMs
          ),
      }
    );

    renderer.removeTask(logicalId);

    // Guard-indeterminate events are additional to the SUCCEEDED/SKIPPED row, never a replacement.
    for (const guard of deleteIndeterminateGuards(deleteResult)) {
      result.guardIndeterminateCount++;
      guardIndeterminateTargets.add(logicalId);
      recordDestroyEvent(ctx.eventRecorder, {
        eventType: 'RESOURCE_GUARD_INDETERMINATE',
        stackName,
        operation: 'DELETE',
        logicalId,
        resourceType: resource.resourceType,
        ...(resource.provisionedBy && { provisionedBy: resource.provisionedBy }),
        ...(resource.physicalId && { physicalId: resource.physicalId }),
        guard: guard.guard,
        reason: guard.reason,
      });
    }

    // A 'skipped' delete may leave the resource alive: never drop its state record.
    if (deleteResult?.outcome === 'skipped') {
      const skipReason = deleteSkipReason(deleteResult) ?? UNSPECIFIED_SKIP_REASON;
      logger.info(
        `  ${formatResourceLine(
          'skipped',
          logicalId,
          resource.resourceType,
          `skipped (${skipReason})`
        )}`
      );
      result.skippedCount++;
      skippedStateTargets.add(stateTargetFor(logicalId, resource.resourceType));
      noteHeldChild(stateTargetFor(logicalId, resource.resourceType));
      if (deleteSkipRetryNeedsDependencies(deleteResult)) {
        result.retrySkippedCount++;
        blockDependenciesOf(
          logicalId,
          `${logicalId} depends on it and a re-run retries its delete`
        );
      }
      recordDestroyEvent(ctx.eventRecorder, {
        eventType: 'RESOURCE_SKIPPED',
        stackName,
        operation: 'DELETE',
        logicalId,
        resourceType: resource.resourceType,
        ...(resource.provisionedBy && { provisionedBy: resource.provisionedBy }),
        ...(resource.physicalId && { physicalId: resource.physicalId }),
        reason: skipReason,
        durationMs: Date.now() - resourceStartedAt,
      });
      return;
    }

    const leftInAws =
      childLeftInAws > 0
        ? (deleteLeftInPlace(deleteResult) ??
          `${childLeftInAws} resource(s) a failed deploy created were left in AWS`)
        : undefined;
    const deletedLine =
      leftInAws !== undefined
        ? formatResourceLine('skipped', logicalId, resource.resourceType, `deleted (${leftInAws})`)
        : formatResourceLine('deleted', logicalId, resource.resourceType);
    logger.info(`  ${deletedLine}`);
    result.skippedCount += childLeftInAws;
    result.journaledOrphanSkips += childLeftInAws;
    result.deletedCount++;
    recordDestroyEvent(ctx.eventRecorder, {
      eventType: 'RESOURCE_SUCCEEDED',
      stackName,
      operation: 'DELETE',
      logicalId,
      resourceType: resource.resourceType,
      ...(resource.provisionedBy && { provisionedBy: resource.provisionedBy }),
      ...(resource.physicalId && { physicalId: resource.physicalId }),
      durationMs: Date.now() - resourceStartedAt,
    });
    if (leftInAws !== undefined) {
      recordDestroyEvent(ctx.eventRecorder, {
        eventType: 'RESOURCE_SKIPPED',
        stackName,
        operation: 'DELETE',
        logicalId,
        resourceType: resource.resourceType,
        ...(resource.provisionedBy && { provisionedBy: resource.provisionedBy }),
        reason: leftInAws,
        durationMs: Date.now() - resourceStartedAt,
      });
    }
    delete remainingResources[logicalId];
    persistStateAfterDelete(logicalId);
  } catch (error) {
    renderer.removeTask(logicalId);
    const msg = describeAwsFailure(error).detail;
    // Typed checks precede the NotFound message match: messages embed user-chosen names that can
    // contain any needle.
    if (!refusedInAws && isAlreadyDeletedFailure(error, msg, [logicalId, resource.physicalId])) {
      logger.debug(`  ${displaySafe(logicalId)} already deleted, removing from state`);
      result.deletedCount++;
      recordDestroyEvent(ctx.eventRecorder, {
        eventType: 'RESOURCE_SUCCEEDED',
        stackName,
        operation: 'DELETE',
        logicalId,
        resourceType: resource.resourceType,
        ...(resource.provisionedBy && { provisionedBy: resource.provisionedBy }),
        ...(resource.physicalId && { physicalId: resource.physicalId }),
        durationMs: Date.now() - resourceStartedAt,
      });
      delete remainingResources[logicalId];
      persistStateAfterDelete(logicalId);
    } else if (error instanceof ResourceTimeoutError) {
      deleteProgress.notGone.add(logicalId);
      const wrapped = new ProvisioningError(
        error.message,
        resource.resourceType,
        logicalId,
        resource.physicalId,
        error
      );
      logger.error(`  ✗ Failed to delete ${displaySafe(logicalId)}:`, wrapped.message);
      result.errorCount++;
      failedStateTargets.add(stateTargetFor(logicalId, resource.resourceType));
      noteHeldChild(stateTargetFor(logicalId, resource.resourceType));
      blockDependenciesOf(logicalId, `${logicalId} depends on it and its delete failed`);
      recordDestroyEvent(ctx.eventRecorder, {
        eventType: 'RESOURCE_FAILED',
        stackName,
        operation: 'DELETE',
        logicalId,
        resourceType: resource.resourceType,
        ...(resource.provisionedBy && { provisionedBy: resource.provisionedBy }),
        durationMs: Date.now() - resourceStartedAt,
        error: extractDeploymentEventError(wrapped),
      });
    } else {
      if (isMarkedNotGone(error)) deleteProgress.notGone.add(logicalId);
      logger.error(`  ✗ Failed to delete ${displaySafe(logicalId)}:`, safeStringify(error));
      const protectionHint = protectionRefusalHint(
        error,
        resource.resourceType,
        ctx.removeProtection,
        resource.physicalId
      );
      if (protectionHint) logger.error(safeMsg`    ${protectionHint}`);
      result.errorCount++;
      failedStateTargets.add(stateTargetFor(logicalId, resource.resourceType));
      noteHeldChild(stateTargetFor(logicalId, resource.resourceType));
      blockDependenciesOf(logicalId, `${logicalId} depends on it and its delete failed`);
      recordDestroyEvent(ctx.eventRecorder, {
        eventType: 'RESOURCE_FAILED',
        stackName,
        operation: 'DELETE',
        logicalId,
        resourceType: resource.resourceType,
        ...(resource.provisionedBy && { provisionedBy: resource.provisionedBy }),
        durationMs: Date.now() - resourceStartedAt,
        error: extractDeploymentEventError(error),
      });
    }
  } finally {
    if (deleteProgress.inFlight.delete(logicalId)) deleteProgress.settled.add(logicalId);
    renderer.removeTask(logicalId);
  }
}
