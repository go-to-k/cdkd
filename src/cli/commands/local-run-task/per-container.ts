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

/** What the cross-stack post-pass needs, when the task references another stack. */
export interface CrossStackPass {
  /** The consumer's region: the exports-index key the resolver was built for. */
  consumerRegion: string;
  /**
   * The producer resolver, built at most ONCE, from the base provider, and
   * only when a pass first needs it: building it reads STS and the state
   * bucket. In mixed mode cross-stack references resolve from the AWS Emulator
   * copy only (cdk-local asks only that side; `mixed-mode-state.ts`), so a
   * group's own provider would build the same resolver again.
   */
  resolver: () => ReturnType<LocalStateProvider['buildCrossStackResolver']>;
}

/** The post-pass's inputs; the shared resolver is built lazily (see {@link CrossStackPass}). */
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

/**
 * The cross-stack post-pass (issue #454): re-attempt the `Fn::ImportValue` /
 * `Fn::GetStackOutput` entries the sync pass dropped, against the producer
 * exports and `context`'s state. `scope` limits it to some containers: in AWS
 * Emulator mixed mode each routing group runs it against its OWN record (the
 * same-stack half of a value such as `Fn::Join` of an import and a `Ref`,
 * go-to-k/cdkd#8417), and the base pass skips those.
 */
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
    // The sync passes already consumed `stateResources` / `pseudoParameters`
    // (when set); the post-pass reuses them so a cross-stack-only env var
    // doesn't re-build the state map.
    resources: context?.stateResources ?? {},
    ...(context?.pseudoParameters && { pseudoParameters: context.pseudoParameters }),
    consumerRegion,
    crossStackResolver: resolver,
    // Issue #2056: a producer output persisted as its `{{resolve:...}}` token
    // resolves against the producer's region at this boundary. The post-pass
    // passes the container the value is for (mixed mode: routed by that
    // container's own exceptions, go-to-k/cdkd#6150, #8409).
    resolveDynamicReferences: (value, producerRegion, workload) =>
      dynamicRefs.resolveString(value, {
        region: producerRegion,
        consumer: `Task ${task.taskDefinitionLogicalId} cross-stack env value`,
        workload,
        // Overrides apply later, at docker-run time, so none can skip this.
        overridable: false,
      }),
  };
  try {
    await applyCrossStackResolverToTask(task, subContext, scope);
  } finally {
    dynamicRefs.dispose();
  }
}

/**
 * AWS Emulator mixed mode (go-to-k/cdkd#6150): give each container the names
 * ITS `"real-aws"` exceptions resolve to. The task was resolved against the
 * record of the exceptions every container shares (`Parameters`); a container
 * whose own section excepts a different set (a DynamoDB exception for one
 * container only, or a `null` clearing one) gets its `environment` and
 * `secrets` from a resolution against a record of its own set. Otherwise a
 * container excepting DynamoDB would get the EMULATOR's table name and address
 * it on real AWS, or the reverse. The image is {@link applyPerContainerImages}'s.
 *
 * Its drop WARNINGS follow too (go-to-k/cdkd#8406): the base pass's lines for
 * that container described values it no longer gets from that pass. With
 * `crossStack`, the group's cross-stack post-pass runs here, against the same
 * record (go-to-k/cdkd#8417). A group whose own copy is MISSING is resolved
 * against no record: its state-derived values drop with a warning rather than
 * keep the other side's names, which it would address on its own side.
 *
 * The base context is reused: only the state record differs, loaded ONCE
 * per distinct excepted set (shared with the image pass, `routingGroupRecords`), so the context's own lookups (STS for the pseudo
 * parameters) and their warnings are not repeated. Returns the names of the
 * containers re-resolved, which the base cross-stack post-pass skips.
 */
export async function applyPerContainerNames(
  task: EcsTask,
  target: string,
  stacks: Parameters<typeof resolveEcsTaskTarget>[1],
  candidate: Parameters<typeof buildEcsImageResolutionContext>[0],
  options: LocalRunTaskOptions,
  baseContext: ImageContext,
  crossStack?: CrossStackPass,
  /** The groups' records, shared with {@link applyPerContainerImages}; loaded here when absent. */
  shared?: RoutingGroupRecords
): Promise<Set<string>> {
  const done = new Set<string>();
  // No base context: the template needs no state, so no name differs by routing.
  if (!getActiveWorkloadAwsWiring()?.mixed || !candidate || !baseContext) return done;
  const records = shared ?? routingGroupRecords(task, candidate, options);
  try {
    for (const group of records.groups) {
      const names = group.names;
      const own$ = await group.record();
      if (!own$) continue;
      const { provider, loaded } = own$;
      const ownContext = { ...baseContext };
      // The SSM parameters too: this group's exceptions route that read (#6307).
      delete ownContext.stateParameters;
      delete ownContext.stateSensitiveParameters;
      if (loaded) {
        // This group's uncaptured `Fn::GetAtt`, read back by ITS provider, the
        // side that owns the record (go-to-k/cdkd#8431).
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
      // Without its own record a pure import still resolves (the producer
      // exports are shared); only the same-stack halves stay dropped.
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

/** One routing group: its containers and its own state record, loaded on first ask. */
export interface RoutingGroupRecord {
  workload: AwsEmulatorWorkload;
  names: string[];
  /** Loaded ONCE; `undefined` when no state source applies to the group. */
  record(): Promise<{ provider: LocalStateProvider; loaded: StateRecord } | undefined>;
}

/**
 * The mixed-mode routing groups of `task` (cdk-local's grouping,
 * go-to-k/cdk-local#905), each record read once and shared by the image and
 * the names pass (go-to-k/cdkd#8440). `dispose` releases every provider made.
 */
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

/**
 * AWS Emulator mixed mode: give each container whose own section routes ECR
 * apart from `Parameters` the IMAGE its own record names (go-to-k/cdkd#8440,
 * docs/local-emulation.md "except ECR for that workload"). The task was
 * resolved against the `Parameters` record, so a container excepting ECR
 * (`AWS_ENDPOINT_URL_ECR: "real-aws"`) would otherwise pull the emulator
 * copy's repository from real ECR, or the reverse. Only a container whose
 * image references a same-stack repository is re-resolved, with that group's
 * record, its region and side (`imagePseudoParametersForTask`). Runs before
 * the `--image-override` selection, which reads the images; the group's env
 * and secrets follow in {@link applyPerContainerNames}.
 */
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
  // Gated on mixed mode and a state source, not on the base record: with the
  // stack on the real side only, the `Parameters` record is missing while a
  // container excepting ECR reads its own.
  if (!getActiveWorkloadAwsWiring()?.mixed || !candidate || !baseContext || !records) return;
  const resources = task.stack.template.Resources ?? {};
  const defs = resources[task.taskDefinitionLogicalId]?.Properties?.['ContainerDefinitions'];
  const rawImage = (name: string): unknown =>
    (Array.isArray(defs) ? (defs as Array<Record<string, unknown>>) : []).find(
      (d) => d?.['Name'] === name
    )?.['Image'];
  for (const group of records.groups) {
    // Only a group routing ECR apart from `Parameters` reads another copy's repository.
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
      // No copy on this group's side: its image names that, never the other side's.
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

/** Replace `into`'s state-derived fields with `mine`'s, the same container resolved for its own routing. */
function adoptOwnResolution(
  task: EcsTask,
  into: ResolvedEcsContainer,
  mine: ResolvedEcsContainer
): void {
  into.environment = mine.environment;
  into.secrets = mine.secrets;
  // Its plaintext keys follow its own environment (go-to-k/cdkd#6307).
  if (mine.resolvedDynamicReferenceKeys) {
    into.resolvedDynamicReferenceKeys = mine.resolvedDynamicReferenceKeys;
  } else {
    delete into.resolvedDynamicReferenceKeys;
  }
  // An argv element names a deployed resource too (go-to-k/cdkd#6271).
  // Same template, so each field is present on both or on neither.
  if (mine.command) into.command = mine.command;
  if (mine.entryPoint) into.entryPoint = mine.entryPoint;
  if (mine.healthCheck) into.healthCheck = mine.healthCheck;
  if (mine.unresolvedCommandElements) {
    into.unresolvedCommandElements = mine.unresolvedCommandElements;
  } else {
    delete into.unresolvedCommandElements;
  }
  // Its drop warnings and dropped secrets are its own pass's (go-to-k/cdkd#8406):
  // the base pass's said a value was dropped that this pass resolved, or named
  // a remedy for a record this container does not read. The task-level copy
  // (`Container '<name>': ...`, printed by the runner) is swapped the same way.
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
