import { diffLogMasker } from '../masking.js';
import type { OldCopiesKeptForConsumers } from '../../../analyzer/destructive-changes.js';
import { subFloorDisplayTainted } from '../sub-floor-display.js';
import { numberParameterText } from '../../scalar-coerce.js';
import { redactParametersForDiff } from '../masking.js';
import { readsNoEchoParameter, settleMovedGrants } from '../../../analyzer/moved-grants.js';
import { childStacksOf } from '../../nested-child-stack.js';
import { securityDiffWithPassedSecretWithheld } from '../../../cli/commands/diff-recursive/passed-secret-display.js';
import { getAccountInfo } from '../../intrinsic-function-resolver.js';
import { GeneratedNameGuard, type GeneratedNameGuardInput } from '../../generated-name-guard.js';
import { withStackScope } from '../../../provisioning/resource-name.js';
import { nextNameGeneration } from '../../../state/name-generation.js';
import { loadKeptInHistory, type KeptInHistorySources } from '../../kept-in-history.js';
import { DeploymentEventsReader } from '../../../state/deployment-events-store.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  checkDestructivePlan,
  isNoEchoPromotionOnly,
  requireDeploymentApproval,
} from '../../deployment-approval.js';
import { recreateTargetIdsFor } from '../../recreate-target-promotion.js';
import { noteAbandonedRun } from '../../../provisioning/providers/create-token-ledger.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { StackState, ResourceChange } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PhaseClock } from '../../../utils/phase-timings.js';
import type { ResolverContext } from '../../intrinsic-resolver/context.js';
import type { StackScope } from '../../../provisioning/resource-name.js';
import { noEchoPositionSources } from '../noecho.js';
import { noEchoParameterValueSeed } from '../../outputs-export-alias.js';
import { exportNamesChanged, outputsDependOnPendingChanges } from '../../export-change-guard.js';
import { resolveTemplateOutputs } from '../../../analyzer/outputs-diff.js';
import { outputMapsEqual } from '../../deploy-value-equality.js';
import { heldVersionSources } from '../../same-content-versions.js';

async function outputsMayChange(
  engine: DeployEngine,
  state: StackState,
  changes: ReadonlyMap<string, ResourceChange>,
  context: ResolverContext,
  recreateTargets: ReadonlySet<string>
): Promise<boolean> {
  const { template, conditions } = context;
  if (outputsDependOnPendingChanges(template, changes, state, conditions, recreateTargets))
    return true;
  const preview: ResolverContext = {
    ...context,
    recordedImports: [],
    recordedOutputReads: [],
    crossStackReads: new Map(),
    publishes: true,
  };
  const sources = noEchoPositionSources(engine.noEchoRun, state.resources, template, conditions);
  const resolved = await resolveTemplateOutputs(
    template,
    // The preview logs resolution errors: never give it the raw exception.
    (value) => engine.resolver.resolve(value, preview).catch(() => undefined),
    conditions,
    state.outputs,
    undefined,
    {
      secrets: new Map(),
      resolveInto: (bag, onMaskServed) => (value) =>
        engine.resolver
          .resolve(value, {
            ...preview,
            recordedSecretValues: bag,
            ...(onMaskServed && { onMaskServed }),
          })
          .catch(() => undefined),
      noEchoParameterValues: noEchoParameterValueSeed(
        template.Parameters,
        context.parameters ?? {},
        context.inheritedSecrets,
        engine.options.parameters
      ),
      ...(sources && { noEchoNameSources: sources }),
    },
    heldVersionSources(state.resources)
  );
  if (resolved.resolutionFailed || !outputMapsEqual(state.outputs ?? {}, resolved.outputs)) {
    return true;
  }
  return exportNamesChanged(state, resolved.exportNames);
}

export async function prepareChangeExecution(
  engine: DeployEngine,
  {
    stackName,
    currentState,
    effectiveTemplate,
    parameterValues,
    changes,
    diffResolverContext,
    idArrivesLater,
    nameScope,
    resolveStackInstanceId,
    startProvenanceCapture,
    clock,
    keptForConsumers,
  }: {
    stackName: string;
    currentState: StackState;
    effectiveTemplate: CloudFormationTemplate;
    parameterValues: Record<string, unknown>;
    changes: Map<string, ResourceChange>;
    diffResolverContext: ResolverContext;
    idArrivesLater: boolean;
    nameScope: () => StackScope;
    resolveStackInstanceId: () => Promise<void>;
    startProvenanceCapture: () => void;
    clock: PhaseClock;
    keptForConsumers?: OldCopiesKeptForConsumers;
  }
): Promise<void> {
  const nonNoEchoChanges = [...changes.values()].filter(
    (c) => c.changeType !== 'NO_CHANGE' && !isNoEchoPromotionOnly(c)
  );
  if (nonNoEchoChanges.length === 0) {
    const readers = [...changes.values()].filter(isNoEchoPromotionOnly).length;
    engine.logger.info(
      safeMsg`No changes detected in the template. Comparing ${String(readers)} resource(s) that read a NoEcho value with AWS.`
    );
  }

  const abandonedRunAt = (
    engine.lockManager as { abandonedRunEndedBy?: (s: string, r: string) => number | undefined }
  ).abandonedRunEndedBy?.(stackName, engine.stackRegion);
  if (abandonedRunAt !== undefined) await noteAbandonedRun(abandonedRunAt);
  const generatedNameGuardInput: GeneratedNameGuardInput = {
    stackName,
    region: engine.stackRegion,
    changes: changes.values(),
    providerFor: (input) => engine.providerRegistry.getProviderFor({ ...input, quiet: true }),
    records: currentState.resources,
    orphans: currentState.orphans,
    loadJournal: () => engine.stateBackend.loadRollbackJournal(stackName, engine.stackRegion),
    loadRetained: () => engine.stateBackend.loadRetainedRecord(stackName, engine.stackRegion),
    loadKeptInHistory: () =>
      loadKeptInHistory(keptHistorySources(engine), stackName, engine.stackRegion),
    accountInfo: () => getAccountInfo(engine.stackRegion),
    warn: (message) => engine.logger.warn(message),
    ...(abandonedRunAt !== undefined && { abandonedRunAt }),
  };
  const startGeneratedNameGuard = (): void => {
    const scope = nameScope();
    const lifetimeId = scope.stackInstanceId;
    engine.generatedNameGuard = withStackScope(scope, () =>
      GeneratedNameGuard.start({
        ...generatedNameGuardInput,
        ...(lifetimeId !== undefined && {
          newScheme: true,
          replacementGeneration: (change) => {
            const record = currentState.resources[change.logicalId];
            if (
              record === undefined ||
              record.resourceType !== change.resourceType ||
              !(
                (change.propertyChanges ?? []).some((pc) => pc.requiresReplacement) ||
                recreateTargetIdsFor(engine.options.recreateTargets, stackName)?.has(
                  change.logicalId
                ) === true
              )
            ) {
              return undefined;
            }
            return nextNameGeneration(record, change.logicalId, lifetimeId);
          },
        }),
      })
    );
    if (engine.generatedNameGuard !== undefined) {
      engine.logger.debug(
        safeMsg`Generated-name check: looking up ${String(engine.generatedNameGuard.size)} planned create(s)`
      );
    }
  };
  if (!idArrivesLater) startGeneratedNameGuard();

  await checkDestructivePlan({
    options: engine.options,
    stackName,
    changes: changes.values(),
    records: currentState.resources,
    template: effectiveTemplate,
    recreateTargetIds: recreateTargetIdsFor(engine.options.recreateTargets, stackName),
  });
  const planAsked = planHookAsked(engine.options.onDestructivePlan, stackName);

  const { approveDeployment, requireApproval } = engine.options;
  const judged =
    requireApproval === 'broadening' &&
    approveDeployment !== undefined &&
    approveDeployment.autoApproves !== true
      ? await settleMovedGrants({
          changes,
          records: currentState.resources,
          template: effectiveTemplate,
          child: childStacksOf({
            stackName,
            childTemplate: engine.secretsRun.fingerprintChildTemplates,
            readRecord: async (name) =>
              (await engine.stateBackend.getState(name, engine.stackRegion))?.state,
            resolve: (value, over) =>
              engine.resolver.resolve(value, {
                ...diffResolverContext,
                ...over,
                parameters: {},
                conditions: {},
              }),
          }),
          holdsSecret: (raw) => readsNoEchoParameter(effectiveTemplate, raw),
          resolve: (value, resources) =>
            engine.resolver.resolve(value, { ...diffResolverContext, resources }),
        })
      : undefined;
  if (judged !== undefined) engine.replacementRun.unjudgedGrants = judged.unjudged;
  const prompted = await requireDeploymentApproval({
    options: engine.options,
    outputsMayChange: (targets) =>
      outputsMayChange(engine, currentState, changes, diffResolverContext, targets),
    reportAllowed: (message) => engine.logger.info(message),
    leaveForLater: (unasked, listed) => {
      engine.replacementRun.unaskedReplacements = unasked;
      engine.replacementRun.listedReplacements = listed;
    },
    stackName,
    changes: judged?.changes ?? changes.values(),
    records: currentState.resources,
    orphans: currentState.orphans,
    supersededResources: currentState.supersededResources,
    ...(keptForConsumers !== undefined && { keptForConsumers }),
    template: effectiveTemplate,
    recreateTargetIds: recreateTargetIdsFor(engine.options.recreateTargets, stackName),
    secretMask: () =>
      diffLogMasker(
        engine.secretsRun,
        engine.maskingDeps(),
        diffResolverContext.recordedSecretValues,
        effectiveTemplate,
        parameterValues,
        currentState.resources,
        numberParameterText(effectiveTemplate, engine.options.parameters)
      ),
    securityShown: (compute, asked) =>
      securityDiffWithPassedSecretWithheld(
        compute,
        new Map(asked.map((change) => [change.logicalId, change])),
        effectiveTemplate,
        engine.secretsRun.subFloorTainted ??
          subFloorDisplayTainted(
            effectiveTemplate,
            redactParametersForDiff(engine.maskingDeps(), parameterValues),
            engine.options.inheritedSecrets
          )
      ),
  });
  if (prompted || planAsked) engine.generatedNameGuard?.noteApprovalPrompted();
  startProvenanceCapture();

  // Reset so fallbacks counted during the diff are not counted again during provisioning.
  engine.resolver.resetPhysicalIdFallbackCount();

  clock.lap('plan checks, approval');
  await resolveStackInstanceId();
  if (idArrivesLater) startGeneratedNameGuard();
  // Write intents only past the prompt and destructive check, under the lock, before the first
  // create.
  engine.generatedNameGuard?.recordPlannedIntents();
}

function planHookAsked(hook: unknown, stackName: string): boolean {
  if (typeof hook !== 'function') return false;
  const asked = (hook as { asked?: unknown }).asked;
  return typeof asked === 'function' && (asked as (name: string) => unknown)(stackName) === true;
}

function keptHistorySources(engine: DeployEngine): KeptInHistorySources {
  const reader = new DeploymentEventsReader(engine.stateBackend);
  return {
    earlierStateResources: (s, r) => engine.stateBackend.earlierStateResources(s, r),
    listRuns: (s, r) => reader.listRuns(s, r),
    readRunEvents: (s, r, id) => reader.readRunEvents(s, r, id),
  };
}
