import { groupWorkloadsRoutedApart, type AwsEmulatorWorkload } from 'cdk-local/internal';
import {
  getActiveWorkloadAwsWiring,
  realAwsException,
  stateRecordProvenance,
} from '../../../local/local-aws-wiring.js';
import { imageRepositoryReference } from '../../../local/image-repo-pseudo.js';
import {
  createRunTaskAccountLookup,
  imagePseudoParametersForTask,
  type RunTaskAccountLookup,
} from './image-pseudo.js';
import { createCallerDynamicReferenceResolver } from '../../../local/dynamic-reference.js';
import {
  applyCrossStackResolverToTask,
  resolveEcsTaskTarget,
  type ResolvedEcsContainer,
} from '../../../local/ecs-task-resolver.js';
import type { LocalStateProvider } from '../../../local/local-state-provider.js';
import type { SubstitutionContext } from '../../../local/state-resolver.js';
import { createLocalStateProvider, resolveCfnFallbackRegion } from '../local-state-source.js';
import {
  buildEcsImageResolutionContext,
  resolveEcsConsumerRegion,
  stateSsmParametersForImageContext,
} from './image-context.js';
import type { LocalRunTaskOptions } from './types.js';
import { readBackEcsTaskAttributes } from '../../../local/state-attribute-readback.js';
import { readEnvOverridesFile } from './env-overrides.js';

type EcsTask = ReturnType<typeof resolveEcsTaskTarget>;
type ImageContext = Parameters<typeof resolveEcsTaskTarget>[2];

export interface CrossStackPass {
  consumerRegion: string;
  resolver: () => ReturnType<LocalStateProvider['buildCrossStackResolver']>;
}

export function prepareCrossStackPass(
  task: EcsTask,
  provider: LocalStateProvider,
  stateRecordRegion: string | undefined,
  options: LocalRunTaskOptions
): CrossStackPass {
  const consumerRegion = resolveEcsConsumerRegion(stateRecordRegion, options, task.stack.region);
  let built: ReturnType<LocalStateProvider['buildCrossStackResolver']> | undefined;
  return {
    consumerRegion,
    resolver: () => (built ??= provider.buildCrossStackResolver(consumerRegion)),
  };
}

export async function runCrossStackPostPass(
  task: EcsTask,
  context: ImageContext,
  pass: CrossStackPass,
  options: LocalRunTaskOptions,
  scope?: { only?: ReadonlySet<string>; except?: ReadonlySet<string> }
): Promise<void> {
  const { consumerRegion } = pass;
  const resolver = await pass.resolver();
  if (!resolver) return;
  const dynamicRefs = createCallerDynamicReferenceResolver(options.profile);
  const subContext: SubstitutionContext = {
    resources: context?.stateResources ?? {},
    ...(context?.pseudoParameters && { pseudoParameters: context.pseudoParameters }),
    consumerRegion,
    crossStackResolver: resolver,
    resolveDynamicReferences: (value, producerRegion, workload) =>
      dynamicRefs.resolveString(value, {
        region: producerRegion,
        consumer: `Task ${task.taskDefinitionLogicalId} cross-stack env value`,
        workload,
        // Env overrides apply later, at docker-run time, so none can skip this.
        overridable: false,
      }),
  };
  try {
    await applyCrossStackResolverToTask(task, subContext, scope);
  } finally {
    dynamicRefs.dispose();
  }
}

export async function applyPerContainerNames(
  task: EcsTask,
  target: string,
  stacks: Parameters<typeof resolveEcsTaskTarget>[1],
  candidate: Parameters<typeof buildEcsImageResolutionContext>[0],
  options: LocalRunTaskOptions,
  baseContext: ImageContext,
  crossStack?: CrossStackPass,
  shared?: RoutingGroupRecords
): Promise<Set<string>> {
  const done = new Set<string>();
  if (!getActiveWorkloadAwsWiring()?.mixed || !candidate || !baseContext) return done;
  const records = shared ?? routingGroupRecords(task, candidate, options);
  try {
    for (const group of records.groups) {
      const names = group.names;
      const own$ = await group.record();
      if (!own$) continue;
      const { provider, loaded } = own$;
      const ownContext = { ...baseContext };
      delete ownContext.stateParameters;
      delete ownContext.stateSensitiveParameters;
      if (loaded) {
        ownContext.stateResources = await readBackEcsTaskAttributes(
          provider,
          loaded.resources,
          candidate,
          { target, containers: names, envOverrides: () => readEnvOverridesFile(options.envVars) }
        );
        Object.assign(ownContext, await stateSsmParametersForImageContext(provider, candidate));
      } else {
        delete ownContext.stateResources;
      }
      const own = resolveEcsTaskTarget(target, stacks, ownContext);
      for (const name of names) {
        const mine = own.containers.find((c) => c.name === name);
        const into = task.containers.find((c) => c.name === name);
        if (!mine || !into) continue;
        adoptOwnResolution(task, into, mine);
        done.add(name);
      }
      if (crossStack) {
        await runCrossStackPostPass(task, ownContext, crossStack, options, {
          only: new Set(names.filter((n) => done.has(n))),
        });
      }
    }
  } finally {
    if (!shared) records.dispose();
  }
  return done;
}

type StateRecord = Awaited<ReturnType<LocalStateProvider['load']>>;

export interface RoutingGroupRecord {
  workload: AwsEmulatorWorkload;
  names: string[];
  record(): Promise<{ provider: LocalStateProvider; loaded: StateRecord } | undefined>;
}

export interface RoutingGroupRecords {
  groups: RoutingGroupRecord[];
  dispose(): void;
}

export function routingGroupRecords(
  task: EcsTask,
  candidate: NonNullable<Parameters<typeof buildEcsImageResolutionContext>[0]>,
  options: LocalRunTaskOptions
): RoutingGroupRecords {
  const made: LocalStateProvider[] = [];
  const groups = groupWorkloadsRoutedApart(task.containers, (c) => ({ containerName: c.name })).map(
    (group): RoutingGroupRecord => {
      let once: ReturnType<RoutingGroupRecord['record']> | undefined;
      return {
        workload: group.workload,
        names: group.items.map((c) => c.name),
        record: () =>
          (once ??= (async () => {
            const provider = createLocalStateProvider(
              options,
              candidate.stackName,
              await resolveCfnFallbackRegion(options, candidate.region),
              { workload: group.workload }
            );
            if (!provider) return undefined;
            made.push(provider);
            return { provider, loaded: await provider.load(candidate.stackName, candidate.region) };
          })()),
      };
    }
  );
  return { groups, dispose: () => made.forEach((p) => p.dispose()) };
}

/** Must run before the `--image-override` selection, which reads the images. */
export async function applyPerContainerImages(
  task: EcsTask,
  target: string,
  stacks: Parameters<typeof resolveEcsTaskTarget>[1],
  candidate: Parameters<typeof buildEcsImageResolutionContext>[0],
  options: LocalRunTaskOptions,
  baseContext: ImageContext,
  accountLookup: RunTaskAccountLookup | undefined,
  records: RoutingGroupRecords | undefined
): Promise<void> {
  // Do not gate on the base record: it can be missing while a container excepting ECR has its own.
  if (!getActiveWorkloadAwsWiring()?.mixed || !candidate || !baseContext || !records) return;
  const resources = task.stack.template.Resources ?? {};
  const defs = resources[task.taskDefinitionLogicalId]?.Properties?.['ContainerDefinitions'];
  const rawImage = (name: string): unknown =>
    (Array.isArray(defs) ? (defs as Array<Record<string, unknown>>) : []).find(
      (d) => d?.['Name'] === name
    )?.['Image'];
  for (const group of records.groups) {
    if (realAwsException('ECR', group.workload) === realAwsException('ECR')) continue;
    const names = group.names.filter(
      (n) => imageRepositoryReference(rawImage(n), resources, 'run-task') !== undefined
    );
    if (names.length === 0) continue;
    const own$ = await group.record();
    if (!own$) continue;
    const { provider, loaded } = own$;
    const ownContext: NonNullable<ImageContext> = { ...baseContext };
    delete ownContext.stateLoadFailureMessage;
    if (loaded) {
      const { realSideLogicalIds } = stateRecordProvenance(loaded);
      ownContext.stateResources = loaded.resources;
      if (realSideLogicalIds) ownContext.stateRealSideLogicalIds = realSideLogicalIds;
      else delete ownContext.stateRealSideLogicalIds;
      ownContext.imagePseudoParameters = await imagePseudoParametersForTask({
        candidate,
        target,
        stateResources: loaded.resources,
        recordRegion: loaded.region,
        realSideLogicalIds,
        options,
        lookup: accountLookup ?? createRunTaskAccountLookup(options),
        runPseudo: baseContext.pseudoParameters,
      });
    } else {
      delete ownContext.stateResources;
      ownContext.imagePseudoParameters = {};
      ownContext.stateLoadFailureMessage =
        (provider as { getLastLoadError?: () => string | undefined }).getLastLoadError?.() ??
        `${provider.label} has no state for stack '${candidate.stackName}'`;
    }
    const own = resolveEcsTaskTarget(target, stacks, ownContext);
    for (const name of names) {
      const mine = own.containers.find((c) => c.name === name);
      const into = task.containers.find((c) => c.name === name);
      if (mine && into) into.image = mine.image;
    }
  }
}

function adoptOwnResolution(
  task: EcsTask,
  into: ResolvedEcsContainer,
  mine: ResolvedEcsContainer
): void {
  into.environment = mine.environment;
  into.secrets = mine.secrets;
  if (mine.resolvedDynamicReferenceKeys) {
    into.resolvedDynamicReferenceKeys = mine.resolvedDynamicReferenceKeys;
  } else {
    delete into.resolvedDynamicReferenceKeys;
  }
  if (mine.command) into.command = mine.command;
  if (mine.entryPoint) into.entryPoint = mine.entryPoint;
  if (mine.healthCheck) into.healthCheck = mine.healthCheck;
  if (mine.unresolvedCommandElements) {
    into.unresolvedCommandElements = mine.unresolvedCommandElements;
  } else {
    delete into.unresolvedCommandElements;
  }
  const mineWarnings = mine.warnings ?? [];
  into.warnings = [...mineWarnings];
  if (mine.droppedSecretNames) into.droppedSecretNames = mine.droppedSecretNames;
  else delete into.droppedSecretNames;
  if (Array.isArray(task.warnings)) {
    const prefix = `Container '${into.name}': `;
    task.warnings = [
      ...task.warnings.filter((w) => !w.startsWith(prefix)),
      ...mineWarnings.map((w) => `${prefix}${w}`),
    ];
  }
}
