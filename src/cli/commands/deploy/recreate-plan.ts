import type { DeployEngineOptions } from '../../../deployment/deploy-engine.js';
import type { InRunConsumers } from '../../../deployment/in-run-consumers.js';
import {
  probeAndRevalidateStateful,
  renderRecreateTargetsErrors,
  validateRecreateTargets,
  type RecreateTarget,
  type RecreateTargetsValidation,
} from '../../../deployment/recreate-targets.js';
import { findReplacedReadersOfRecreateTargets } from '../../../deployment/recreate-target-readers.js';
import type { ProviderClasses } from '../../../provisioning/register-providers.js';
import { withSkipPrefix } from '../../../provisioning/resource-name.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import {
  refuseMalformedResourceEntriesForDeploy,
  refuseMalformedResourcesForDeploy,
} from '../../../state/malformed-resources-bag.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { AssemblyStack } from '../../../synthesis/assembly-reader.js';
import { STATE_SCHEMA_VERSION_CURRENT, type StackState } from '../../../types/state.js';
import { AwsClients, runWithStackAwsClients } from '../../../utils/aws-clients.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { promptRecreateConfirm } from '../recreate-confirm-prompt.js';
import { consumersLeftBehind, findDownstreamConsumers } from '../recreate-downstream-consumers.js';
import { recreateTargetsForStack } from './recreate-target-checks.js';
import { createStackProviderRegistry, preferSdkRouteEntries } from './stack-provider-registry.js';
import type { DeployCommandOptions } from './types.js';

export type RecreateTargetSet = NonNullable<DeployEngineOptions['recreateTargets']>;

export interface PlannedRecreate {
  targets: RecreateTargetSet;
  /**
   * Judges the targets again when the stack's turn comes: a log group empty at the confirmation
   * may hold data by now, and the engine exempts these targets from its own stateful check.
   */
  recheck: () => Promise<void>;
}

interface RecreatePlanInput {
  targetStacks: readonly AssemblyStack[];
  regionOf: (stack: AssemblyStack) => string;
  /** Tells apart stacks of one name in several regions. */
  labelOf: (stack: AssemblyStack) => string;
  options: DeployCommandOptions;
  providerClasses: ProviderClasses;
  stateBackend: S3StateBackend;
  stateBucket: string;
  baseRegion: string;
  skipPrefix: boolean;
  refusalRecovery: LockRecoveryContext;
  inRunConsumers: (stack: AssemblyStack) => InRunConsumers;
}

interface ValidatedStack {
  stackInfo: AssemblyStack;
  state: StackState;
  validation: RecreateTargetsValidation;
}

/**
 * Judges and confirms every recreate of the run before its first stack starts: a stack's turn comes
 * after the stacks before it changed, and its output is buffered until it ends, plan included.
 * `undefined` means the user declined, which stops the whole run.
 */
export async function planRecreateTargets(
  input: RecreatePlanInput
): Promise<ReadonlyMap<AssemblyStack, PlannedRecreate> | undefined> {
  const planned = new Map<AssemblyStack, PlannedRecreate>();
  const inStackScope = async <T>(
    stackInfo: AssemblyStack,
    run: (clients: AwsClients) => Promise<T>
  ) => {
    const clients = new AwsClients({
      region: input.regionOf(stackInfo),
      ...(input.options.profile && { profile: input.options.profile }),
    });
    try {
      return await withSkipPrefix(input.skipPrefix, () =>
        runWithStackAwsClients(clients, () => run(clients))
      );
    } finally {
      clients.destroy();
    }
  };
  const judge = (stackInfo: AssemblyStack) =>
    inStackScope(stackInfo, (clients) =>
      validateStack(
        input,
        stackInfo,
        recreateTargetsForStack(input.options, stackInfo.template),
        clients
      )
    );

  const validated: ValidatedStack[] = [];
  for (const stackInfo of input.targetStacks) {
    const own = recreateTargetsForStack(input.options, stackInfo.template);
    if (own.viaCcApi.length === 0 && own.viaSdkProvider.length === 0) continue;
    validated.push(await judge(stackInfo));
  }
  for (const { stackInfo, state, validation } of validated) {
    if (!(await inStackScope(stackInfo, () => confirmStack(input, stackInfo, state, validation)))) {
      return undefined;
    }
    const idsOf = (direction: 'to-cc-api' | 'to-sdk'): Set<string> =>
      new Set(validation.targets.filter((t) => t.direction === direction).map((t) => t.logicalId));
    // The ids must travel with the stack name: options spread into nested child engines, where
    // logical ids can collide.
    const targets: RecreateTargetSet = {
      stackName: stackInfo.stackName,
      viaCcApi: idsOf('to-cc-api'),
      viaSdkProvider: idsOf('to-sdk'),
    };
    planned.set(stackInfo, {
      targets,
      recheck: async () =>
        refuseUnconfirmed(
          input.labelOf(stackInfo),
          validation.targets,
          (await judge(stackInfo)).validation.targets
        ),
    });
  }
  return planned;
}

/** The user confirmed these copies, as the plan showed them, not whatever the ids name later. */
function refuseUnconfirmed(
  stackLabel: string,
  confirmed: readonly RecreateTarget[],
  current: readonly RecreateTarget[]
): void {
  const now = new Map(current.map((t) => [t.logicalId, t]));
  // One id string can name resources of two types.
  const moved = confirmed.filter((t) => {
    const copy = now.get(t.logicalId);
    return copy?.physicalId !== t.physicalId || copy.resourceType !== t.resourceType;
  });
  if (moved.length > 0) {
    throw new CdkdError(
      safeMsg`Stack ${stackLabel}: another deploy replaced ${moved.map((t) => t.logicalId).join(', ')} after you confirmed the recreate. Nothing was recreated in this stack. Run the deploy again to confirm the new copy.`,
      'RECREATE_TARGETS_INVALID'
    );
  }
  const shownUnresolved = new Set(
    confirmed.filter((t) => t.probeUnresolved).map((t) => t.logicalId)
  );
  const unread = current.filter((t) => t.probeUnresolved && !shownUnresolved.has(t.logicalId));
  if (unread.length > 0) {
    throw new CdkdError(
      safeMsg`Stack ${stackLabel}: ${unread.map((t) => t.logicalId).join(', ')} was empty when you confirmed the recreate, and cdkd can no longer read whether it still is. Nothing was recreated in this stack. Run the deploy again.`,
      'RECREATE_TARGETS_INVALID'
    );
  }
}

async function validateStack(
  input: RecreatePlanInput,
  stackInfo: AssemblyStack,
  own: { viaCcApi: string[]; viaSdkProvider: string[] },
  clients: AwsClients
): Promise<ValidatedStack> {
  const { options, refusalRecovery } = input;
  const stackRegion = input.regionOf(stackInfo);
  const registry = createStackProviderRegistry(input.providerClasses, options, input.stateBucket);
  const stateForRecreateCheck = await input.stateBackend.getState(stackInfo.stackName, stackRegion);
  // Refuse malformed state here too, resource bag first: target validation reads rows before
  // the engine's own load check.
  if (stateForRecreateCheck) {
    refuseMalformedResourcesForDeploy(
      stateForRecreateCheck.state,
      stackInfo.stackName,
      stackRegion,
      refusalRecovery
    );
    refuseMalformedResourceEntriesForDeploy(
      stateForRecreateCheck.state,
      stackInfo.stackName,
      stackRegion,
      refusalRecovery
    );
  }
  const state = stateForRecreateCheck?.state ?? {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: stackInfo.stackName,
    region: stackRegion,
    resources: {},
    outputs: {},
    lastModified: Date.now(),
  };
  const syncValidation = validateRecreateTargets({
    template: stackInfo.template,
    state,
    recreateViaCcApi: own.viaCcApi,
    recreateViaSdkProvider: own.viaSdkProvider,
    allowUnsupportedProperties: new Set(preferSdkRouteEntries(options)),
    forceStatefulRecreation: options.forceStatefulRecreation ?? false,
    // Not `hasProvider`: it is true for Cloud Control-only types too; only 'sdk' means a
    // dedicated SDK provider exists.
    hasSdkProvider: (rt) => registry.getProviderType(rt) === 'sdk',
    ccRouteUnavailableReason: (rt) => registry.ccRouteUnavailableReason(rt),
  });
  const validation = await probeAndRevalidateStateful({
    validation: syncValidation,
    clients: {
      s3: clients.s3,
      cloudWatchLogs: clients.cloudWatchLogs,
      expectedRegion: stateForRecreateCheck?.state.region,
      // A diverged body region makes the region compare pass by construction; the probe must
      // not read not-found as "empty".
      ...(stateForRecreateCheck?.divergentBodyRegion !== undefined && {
        expectedRegionDiverged: true,
      }),
    },
    forceStatefulRecreation: options.forceStatefulRecreation ?? false,
  });
  const errorBlock = renderRecreateTargetsErrors(validation);
  if (errorBlock) {
    throw new CdkdError(
      input.targetStacks.length > 1
        ? safeMsg`Stack ${input.labelOf(stackInfo)}: ` + errorBlock
        : errorBlock,
      'RECREATE_TARGETS_INVALID'
    );
  }
  return { stackInfo, state, validation };
}

async function confirmStack(
  input: RecreatePlanInput,
  stackInfo: AssemblyStack,
  state: StackState,
  validation: RecreateTargetsValidation
): Promise<boolean> {
  const replacedReaders = await findReplacedReadersOfRecreateTargets({
    template: stackInfo.template,
    state,
    targetIds: validation.targets.map((t) => t.logicalId),
  });
  const downstreamConsumers = consumersLeftBehind(
    await findDownstreamConsumers({
      producerStack: stackInfo.stackName,
      producerRegion: input.regionOf(stackInfo),
      stateBackend: input.stateBackend,
      baseRegion: input.baseRegion,
    }),
    stackInfo.stackName,
    input.inRunConsumers(stackInfo)
  );
  return promptRecreateConfirm({
    stackName: input.labelOf(stackInfo),
    targets: validation.targets,
    yes: input.options.yes ?? false,
    forceStatefulRecreation: input.options.forceStatefulRecreation ?? false,
    downstreamConsumers,
    replacedReaders,
  });
}
