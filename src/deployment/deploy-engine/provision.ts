import { warnUnwaitedCreationPolicy } from './signal-receiver-run.js';
import { markCreateNameTaken } from './execute/name-taken-create.js';
import {
  type DeployEngine,
  EMPTY_SECRETS,
  type ProvisionCounts,
  type ResourceOutcomeSignal,
} from '../deploy-engine.js';
import {
  maskForResource,
  noteSecretNamedReads,
  noteSecretNamedRecord,
  printingSecretsFor,
  secretNameBagFor,
} from './masking.js';
import {
  type DeploymentResourceOperation,
  extractDeploymentEventError,
} from '../../types/deployment-events.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import type { ResourceChange, ResourceState } from '../../types/state.js';
import { hasAddressablePhysicalId } from '../../state/malformed-resources-bag.js';
import {
  isRethrownDeleteFailure,
  protectionRefusalNote,
} from '../../provisioning/protection-refusal.js';
import { ProvisioningError, ResourceTimeoutError } from '../../utils/error-handler.js';
import { resourceDeadlineBudget } from './resource-budget.js';
import { getLiveRenderer } from '../../utils/live-renderer.js';
import { updateReplacesForCertain } from '../../analyzer/replacement-certainty.js';
import { withOptionalResourceDeadline } from '../optional-resource-deadline.js';
import { formatWarnElapsed } from '../resource-deadline.js';
import {
  maskSecretsInError,
  maskSecretsInText,
  printingCorpusOf,
  recordLogOnlyValue,
} from '../secret-redaction.js';
import {
  type NestedChildUnaddressed,
  collectNestedChildUnaddressed,
} from '../../provisioning/nested-stack-context.js';
import {
  priorAttemptLookup,
  priorAttemptsInJournal,
  provenOrphanIdsInJournal,
  withPriorAttempts,
} from '../prior-attempt-scope.js';
import { withStackRecords } from '../stack-records-scope.js';
import { withPrintingSecrets } from '../resource-secrets-scope.js';
import { secretNamesStoredIn } from '../secret-name-needles.js';
import { type ReportedDeleteGuard, collectDeleteGuards } from '../delete-guard-scope.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { deriveLabelRouting } from '../label-routing.js';
import { peekRoutingForLabel, recreateDirectionFor } from './routing.js';
import { orphanedNameCollisionAdvice } from './name-collision.js';
import { provisionDelete } from './delete.js';
import { provisionCreate } from './create.js';
import { awaitNoEchoMacsFor } from './noecho-macs.js';
import { provisionUpdate } from './update.js';

const NESTED_STACK_ROW_TYPE = 'AWS::CloudFormation::Stack';

export async function provisionResource(
  engine: DeployEngine,
  logicalId: string,
  change: ResourceChange,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  template?: CloudFormationTemplate,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>,
  counts?: ProvisionCounts,
  progress?: { current: number; total: number }
): Promise<ResourceOutcomeSignal | void> {
  const resourceType = change.resourceType;

  const renderer = getLiveRenderer();
  const labelRecreateDirection = recreateDirectionFor(engine.options, stackName, logicalId);
  const labelRecordedType = stateResources[logicalId]?.resourceType;
  // A replacement ceiling does not count here; the UPDATE arm re-labels if it stands.
  const needsReplacement =
    updateReplacesForCertain(change, labelRecordedType) || labelRecreateDirection !== undefined;
  const verb =
    change.changeType === 'CREATE'
      ? 'Creating'
      : change.changeType === 'DELETE'
        ? 'Deleting'
        : needsReplacement
          ? 'Replacing'
          : 'Updating';
  const labelRouting = peekRoutingForLabel(
    engine.providerRegistry,
    engine.options,
    change,
    stateResources[logicalId],
    stackName,
    logicalId,
    needsReplacement,
    labelRecreateDirection
  );
  const routingTag = labelRouting === 'cc-api' ? ' [CC API]' : '';
  const baseLabel = `${verb} ${logicalId} (${resourceType})${routingTag}`;
  renderer.addTask(logicalId, baseLabel);
  engine.liveTaskLabels.set(logicalId, { label: baseLabel, replacing: needsReplacement });

  const operationKind: 'CREATE' | 'UPDATE' | 'DELETE' =
    change.changeType === 'CREATE'
      ? 'CREATE'
      : change.changeType === 'DELETE'
        ? 'DELETE'
        : 'UPDATE';

  const recorded = stateResources[logicalId];
  const { warnAfterMs, timeoutMs } = resourceDeadlineBudget(
    engine,
    resourceType,
    operationKind,
    mayRunThroughCloudControl(engine, change, recorded, labelRouting),
    // A type changed under one logical id: the replacement deletes the old type's resource.
    recorded?.provisionedBy === 'cc-api' && recorded.resourceType !== resourceType
      ? recorded.resourceType
      : undefined
  );

  const eventOp: DeploymentResourceOperation = operationKind;
  const resourceStartedAt = Date.now();
  engine.recordEvent({
    eventType: 'RESOURCE_STARTED',
    stackName,
    operation: eventOp,
    logicalId,
    resourceType,
    ...(labelRouting && { provisionedBy: labelRouting }),
  });

  let deleteSkipped: string | undefined;
  let updatePartial: string | undefined;
  // Snapshot before the body: a replacement re-points the state record to the new physical id.
  const physicalIdBeforeUpdate = stateResources[logicalId]?.physicalId;
  const provisionedByBeforeUpdate = stateResources[logicalId]?.provisionedBy;
  // Before the body, so lines naming the old physical id mask a secret-derived name.
  noteSecretNamedRecord(engine.secretsRun, logicalId, stateResources[logicalId]);
  const readsRegistry = secretNameBagFor(engine.secretsRun, logicalId);
  for (const needle of secretNamesStoredIn(
    stateResources[logicalId],
    printingCorpusOf(engine.secretsRun.preDeploySecretNamedRecords ?? new Map()).keys()
  )) {
    recordLogOnlyValue(readsRegistry, needle);
  }
  if (change.changeType === 'DELETE') {
    noteSecretNamedReads(engine.secretsRun, logicalId, stateResources[logicalId], stateResources);
  }
  // A child's stored values can hold a name passed in an earlier run; judge with records as the
  // deploy found them.
  if (resourceType === NESTED_STACK_ROW_TYPE) {
    const registry = secretNameBagFor(engine.secretsRun, logicalId);
    for (const needle of printingCorpusOf(
      engine.secretsRun.preDeploySecretNamedRecords ?? new Map()
    ).keys()) {
      recordLogOnlyValue(registry, needle);
    }
  }
  const printingRegistry = secretNameBagFor(engine.secretsRun, logicalId);
  let nestedChildUnaddressed: NestedChildUnaddressed | undefined;
  const deleteGuards: ReportedDeleteGuard[] = [];
  try {
    await withPrintingSecrets(printingRegistry, () =>
      withOptionalResourceDeadline(
        trackInFlightBody(engine, logicalId, async () => {
          try {
            const { value: bodyResult, unaddressed } = await collectDeleteGuards(deleteGuards, () =>
              collectNestedChildUnaddressed(() =>
                provisionResourceBody(
                  engine,
                  logicalId,
                  change,
                  stateResources,
                  stackName,
                  template,
                  parameterValues,
                  conditions,
                  counts,
                  progress
                )
              )
            );
            deleteSkipped = bodyResult?.deleteSkipped;
            updatePartial = bodyResult?.updatePartial;
            const replacedSkip = engine.replacementRun.replacedDeleteSkips.get(logicalId);
            if (replacedSkip !== undefined) {
              engine.replacementRun.replacedDeleteSkips.delete(logicalId);
              if (updatePartial === undefined) {
                updatePartial = replacedSkip;
                if (counts) {
                  counts.updated = Math.max(0, counts.updated - 1);
                  counts.updatePartial++;
                }
              } else {
                updatePartial = `${updatePartial}; ${replacedSkip}`;
              }
            }
            const deferred = engine.replacementRun.deferredReplacedDeletes?.get(logicalId);
            if (deferred !== undefined && updatePartial !== undefined) deferred.rowPartial = true;
            nestedChildUnaddressed = unaddressed;
          } finally {
            // 'DELETE' even on an UPDATE row. physicalId skips the derived-name mask on purpose:
            // cleanup needs the real id.
            for (const guard of deleteGuards.splice(0)) {
              engine.recordEvent({
                eventType: 'RESOURCE_GUARD_INDETERMINATE',
                stackName,
                operation: 'DELETE',
                logicalId,
                resourceType: guard.resourceType,
                ...(guard.provisionedBy && { provisionedBy: guard.provisionedBy }),
                ...(guard.physicalId && {
                  physicalId: maskSecretsInText(
                    guard.physicalId,
                    engine.secretsRun.perResourceSecrets.get(logicalId) ?? EMPTY_SECRETS
                  ),
                }),
                guard: guard.guard,
                reason: guard.reason,
              });
            }
          }
        }),
        {
          warnAfterMs,
          timeoutMs,
          onWarn: (elapsedMs) => {
            const elapsed = formatWarnElapsed(elapsedMs);
            const warnSuffix = ` [taking longer than expected, ${elapsed}+]`;
            const current = engine.liveTaskLabels.get(logicalId);
            if (current !== undefined) current.warnSuffix = warnSuffix;
            renderer.updateTaskLabel(logicalId, `${current?.label ?? baseLabel}${warnSuffix}`);
            renderer.printAbove(() => {
              engine.logger.warn(
                safeMsg`${logicalId} (${resourceType}) has been ${operationKind === 'CREATE' ? 'creating' : operationKind === 'DELETE' ? 'deleting' : 'updating'} for ${elapsed} — still waiting`
              );
            });
          },
          onTimeout: (elapsedMs) =>
            new ResourceTimeoutError(
              logicalId,
              resourceType,
              engine.stackRegion,
              elapsedMs,
              operationKind,
              timeoutMs ?? elapsedMs
            ),
        }
      )
    );
    // Count only: the child already logged each survivor and recorded its RESOURCE_SKIPPED.
    if (counts && nestedChildUnaddressed) {
      counts.deleteSkipped += nestedChildUnaddressed.deleteSkipped;
      counts.updatePartial += nestedChildUnaddressed.updatePartial;
      counts.nestedUpdatePartial += nestedChildUnaddressed.updatePartial;
      if ((nestedChildUnaddressed.queuedRemovals ?? 0) > 0) {
        counts.queuedRemovals =
          (counts.queuedRemovals ?? 0) + nestedChildUnaddressed.queuedRemovals!;
      }
    }
    if (deleteSkipped !== undefined) {
      engine.recordEvent({
        eventType: 'RESOURCE_SKIPPED',
        stackName,
        operation: eventOp,
        logicalId,
        resourceType,
        ...(stateResources[logicalId]?.provisionedBy
          ? { provisionedBy: stateResources[logicalId]?.provisionedBy }
          : labelRouting && { provisionedBy: labelRouting }),
        ...(stateResources[logicalId] !== undefined &&
          hasAddressablePhysicalId(stateResources[logicalId]) && {
            physicalId: stateResources[logicalId].physicalId,
          }),
        reason: deleteSkipped,
        durationMs: Date.now() - resourceStartedAt,
      });
      return { deleteSkipped };
    }
    if (updatePartial !== undefined) {
      engine.recordEvent({
        eventType: 'RESOURCE_SKIPPED',
        stackName,
        operation: eventOp,
        logicalId,
        resourceType,
        ...(provisionedByBeforeUpdate
          ? { provisionedBy: provisionedByBeforeUpdate }
          : labelRouting && { provisionedBy: labelRouting }),
        ...(physicalIdBeforeUpdate && { physicalId: physicalIdBeforeUpdate }),
        reason: updatePartial,
        durationMs: Date.now() - resourceStartedAt,
      });
    }
    engine.recordEvent({
      eventType: 'RESOURCE_SUCCEEDED',
      stackName,
      operation: eventOp,
      logicalId,
      resourceType,
      ...(stateResources[logicalId]?.provisionedBy
        ? { provisionedBy: stateResources[logicalId]?.provisionedBy }
        : labelRouting && { provisionedBy: labelRouting }),
      ...(stateResources[logicalId]?.physicalId && {
        physicalId: stateResources[logicalId]?.physicalId,
      }),
      durationMs: Date.now() - resourceStartedAt,
    });
  } catch (error) {
    renderer.removeTask(logicalId);
    const message = describeAwsFailure(error).detail;
    // Keep the `logger.error` template below untagged (check-docs-error-strings reads only
    // untagged ones); flatten only the logical id and mask the whole line.
    const shownMessage = maskForResource(engine.secretsRun, logicalId, message);
    const shownId = safeMsg`${logicalId}`;
    const protectionNote =
      change.changeType === 'UPDATE' && isRethrownDeleteFailure(error)
        ? protectionRefusalNote(error, stateResources[logicalId]?.physicalId)
        : '';
    engine.logger.error(
      maskForResource(
        engine.secretsRun,
        logicalId,
        `Failed to ${change.changeType.toLowerCase()} ${shownId}: ${shownMessage}${protectionNote}`
      )
    );

    const orphanAdvice = orphanedNameCollisionAdvice(
      engine.providerRegistry,
      change.changeType,
      logicalId,
      error,
      change.desiredProperties
    );
    if (orphanAdvice) {
      engine.logger.error(maskForResource(engine.secretsRun, logicalId, orphanAdvice));
    }

    // Error metadata only, never resource properties.
    engine.recordEvent({
      eventType: 'RESOURCE_FAILED',
      stackName,
      operation: eventOp,
      logicalId,
      resourceType,
      ...(stateResources[logicalId]?.provisionedBy
        ? { provisionedBy: stateResources[logicalId]?.provisionedBy }
        : labelRouting && { provisionedBy: labelRouting }),
      durationMs: Date.now() - resourceStartedAt,
      error: extractDeploymentEventError(error),
    });

    // Mask the cause too: formatError prints it at the CLI boundary. Do it after the recordEvent
    // above, which masks its own copy.
    throw markCreateNameTaken(
      new ProvisioningError(
        safeMsg`Failed to ${change.changeType.toLowerCase()} resource ${logicalId}`,
        resourceType,
        logicalId,
        stateResources[logicalId]?.physicalId,
        error instanceof Error
          ? maskSecretsInError(
              error,
              printingSecretsFor(engine.secretsRun, logicalId) ?? EMPTY_SECRETS
            )
          : undefined
      ),
      error,
      logicalId,
      change.changeType
    );
  } finally {
    renderer.removeTask(logicalId);
  }
}

/**
 * The deadline starts before the route is final: an UPDATE may delete a record Cloud Control made,
 * or create a replacement through it.
 */
function mayRunThroughCloudControl(
  engine: DeployEngine,
  change: ResourceChange,
  recorded: ResourceState | undefined,
  labelRouting: 'sdk' | 'cc-api' | undefined
): boolean {
  if (change.changeType === 'DELETE') {
    // Asks the registry: a type in STICKY_CC_MIGRATION_EXEMPT goes back to its SDK provider.
    try {
      return (
        engine.providerRegistry.getProviderFor({
          resourceType: change.resourceType,
          provisionedBy: recorded?.provisionedBy,
          quiet: true,
        }).provisionedBy === 'cc-api'
      );
    } catch {
      return false;
    }
  }
  if (labelRouting === 'cc-api' || recorded?.provisionedBy === 'cc-api') return true;
  if (change.changeType === 'CREATE') return false;
  // Routed as a new resource, which is also the route of a record that names none.
  return (
    deriveLabelRouting({ ...change, changeType: 'CREATE' }, undefined, engine.providerRegistry) ===
    'cc-api'
  );
}

function trackInFlightBody<T>(
  engine: DeployEngine,
  logicalId: string,
  body: () => Promise<T>
): () => Promise<T> {
  return () => {
    const running = body();
    const entry: Promise<boolean> = running.then(
      () => true,
      () => false
    );
    engine.inFlightBodies.set(logicalId, entry);
    void entry.then(() => {
      if (engine.inFlightBodies.get(logicalId) === entry) engine.inFlightBodies.delete(logicalId);
    });
    return running;
  };
}

export async function provisionResourceBody(
  engine: DeployEngine,
  logicalId: string,
  change: ResourceChange,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  template?: CloudFormationTemplate,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>,
  counts?: ProvisionCounts,
  progress?: { current: number; total: number }
): Promise<ResourceOutcomeSignal | void> {
  const loadJournal = () => engine.stateBackend.loadRollbackJournal(stackName, engine.stackRegion);
  const priorAttempts = priorAttemptLookup(
    logicalId,
    async () => priorAttemptsInJournal(await loadJournal(), logicalId, change.resourceType),
    async () => provenOrphanIdsInJournal(await loadJournal(), logicalId, change.resourceType)
  );
  // Await first: the UPDATE comparison and the save read the NoEcho MACs synchronously.
  if (change.changeType === 'CREATE' || change.changeType === 'UPDATE') {
    await awaitNoEchoMacsFor(engine, logicalId, stateResources, template, conditions);
  }
  // Bound for every change type: a DELETE checks which other records still hold its resource.
  return withStackRecords(
    engine.stackRecordsView,
    (): Promise<ResourceOutcomeSignal | void> | undefined => {
      switch (change.changeType) {
        case 'CREATE':
          return withPriorAttempts(priorAttempts, () =>
            provisionCreate(
              engine,
              logicalId,
              change,
              stateResources,
              stackName,
              template,
              parameterValues,
              conditions,
              counts,
              progress
            )
          ).then((outcome) => {
            warnUnwaitedCreationPolicy(engine, logicalId, template);
            return outcome;
          });
        case 'UPDATE':
          return withPriorAttempts(priorAttempts, () =>
            provisionUpdate(
              engine,
              logicalId,
              change,
              stateResources,
              stackName,
              template,
              parameterValues,
              conditions,
              counts,
              progress
            )
          );
        case 'DELETE':
          return provisionDelete(
            engine.deleteDeps(),
            logicalId,
            change,
            stateResources,
            stackName,
            template,
            counts,
            progress
          );
      }
      return undefined;
    }
  );
}
