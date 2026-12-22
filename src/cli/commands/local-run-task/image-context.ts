import { getLogger } from '../../../utils/logger.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import {
  emulatorDefaultRegion,
  namedEnvAwsRegion,
} from '../../../utils/emulator-default-region.js';
import {
  derivePartitionAndUrlSuffix,
  detectEcsImageResolutionNeeds,
  ecsTaskLogicalIdInStack,
  type EcsImageResolutionContext,
} from '../../../local/ecs-task-resolver.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import { matchStacks, nestedOwnerOfLogicalId } from '../../stack-matcher.js';
import { stackForPathFormTarget } from '../../cdk-path.js';
import { loadBootstrapContainerRepo } from '../local-state-loader.js';
import type { LocalStateProvider } from '../../../local/local-state-provider.js';
import type { LocalRunTaskOptions } from './types.js';
import {
  realAwsException,
  stateRecordProvenance,
  stateRoleRecordIsEmulatorSide,
} from '../../../local/local-aws-wiring.js';
import { templateSsmParameters } from '../../../local/state-ssm-parameters.js';
import { withDeployedStackName } from '../local-state-source.js';
import { readBackEcsTaskAttributes } from '../../../local/state-attribute-readback.js';
import { readEnvOverridesFile } from './env-overrides.js';
import {
  runTaskFallsBackToRunPseudo,
  createRunTaskAccountLookup,
  imagePseudoParametersForTask,
  type RunTaskAccountLookup,
} from './image-pseudo.js';

export async function stateSsmParametersForImageContext(
  stateProvider: LocalStateProvider,
  candidate: Pick<StackInfo, 'template'>
): Promise<Pick<EcsImageResolutionContext, 'stateParameters' | 'stateSensitiveParameters'>> {
  const ssm = await templateSsmParameters(stateProvider, candidate.template);
  return {
    ...(ssm.parameters && { stateParameters: ssm.parameters }),
    ...(ssm.sensitiveParameters && { stateSensitiveParameters: [...ssm.sensitiveParameters] }),
  };
}

/**
 * Region the cross-stack resolver is scoped to for `cdkd local run-task`
 * (issue #1836).
 *
 * This value does THREE things (round 3 said TWO and was wrong — corrected in
 * round 4), and the first is why the state record's own spelling outranks the env
 * chain:
 *
 * 1. it becomes the exports-index KEY `cdkd/_index/{region}/exports.json`;
 * 2. it is the same-region filter of the index-miss per-stack scan; and
 * 3. via `SubstitutionContext.consumerRegion`, it is cdk-local's DEFAULT producer
 *    region for an `Fn::GetStackOutput` that carries no explicit `Region` — i.e.
 *    it becomes the `cdkd/{producer}/{region}/state.json` key that intrinsic
 *    reads.
 *
 * All three land in `buildCrossStackResolver` (`local-state-loader.ts`), whose
 * `resolveImport` scan (2) and — since round 4 — `resolveGetStackOutput` (3) fold
 * BOTH sides for the comparison / recovery, while (1) is deliberately raw.
 *
 * `local invoke` / `local invoke-agentcore` both pass `loaded.region` there; this
 * command passed a FOLDED env-chain value instead, so the two commands keyed one
 * index differently — and a key the state records do not spell makes
 * `ExportIndexStore`'s rebuild filter match zero refs and PUT an EMPTY index,
 * permanently degrading every `Fn::ImportValue` to the O(N) scan. Keyed by a
 * record's spelling the filter always matches.
 *
 * The env-chain arm remains for the case where no state record was loaded at all
 * (nothing in the task needed one), and it stays FOLDED for the reason the rest
 * of this file folds: both env-var links escape the handler-entry `--region`
 * fold, and a raw upper-cased spelling reaches an S3 key and an SDK client.
 *
 * @internal exported for unit tests.
 */
export function resolveEcsConsumerRegion(
  stateRecordRegion: string | undefined,
  options: Pick<LocalRunTaskOptions, 'region'>,
  synthRegion: string | undefined
): string {
  if (stateRecordRegion) return stateRecordRegion;
  return canonicalizeRegion(
    // `||`, not `??`: a blank `--region ''` must fall through to the env region.
    (options.region || namedEnvAwsRegion()) ??
      process.env['AWS_DEFAULT_REGION'] ??
      synthRegion ??
      emulatorDefaultRegion() ??
      'us-east-1'
  );
}

export interface EcsImageResolutionResult {
  context?: EcsImageResolutionContext;
  stateRecordRegion?: string;
  accountLookup?: RunTaskAccountLookup;
}

/**
 * Build the substitution context the ECS task resolver consumes (issue
 * #264), plus the region of the state record it loaded (if any — issue #1836;
 * see {@link resolveEcsConsumerRegion} for what reads it). `context` is
 * `undefined` when no container's `Image` field needs substitution — the
 * resolver behaves as before in that case.
 *
 * Tier 1 (pseudo parameters) fires `sts:GetCallerIdentity` once for
 * `${AWS::AccountId}`; region / partition / URL suffix come from the CLI
 * (`--region` → env vars → synth-derived stack region → the loaded state
 * record's region, go-to-k/cdkd#6325). Tier 2 (state
 * load) routes through the active {@link LocalStateProvider} so both
 * `--from-state` and `--from-cfn-stack` produce the same downstream
 * context shape (issue #606).
 *
 * The resolved region is CANONICALIZED (issue #1795) before anything consumes
 * it. That covers all four sources — `--region`, both env vars, and the
 * synth-derived stack region — and all three consumers: the STS client built
 * for `${AWS::AccountId}`, the `${AWS::URLSuffix}` / `${AWS::Partition}`
 * derivation, and the `${AWS::Region}` value itself.
 *
 * @internal exported for unit tests.
 */
export async function buildEcsImageResolutionContext(
  candidate: StackInfo | undefined,
  stateProvider: LocalStateProvider | undefined,
  options: LocalRunTaskOptions,
  target?: string
): Promise<EcsImageResolutionResult> {
  const logger = getLogger();
  if (!candidate) return {};

  const needs = detectEcsImageResolutionNeeds(
    candidate,
    target === undefined ? undefined : ecsTaskLogicalIdInStack(target, candidate)
  );
  const roleRecordUsable = !taskRoleRecordIsEmulatorSide();
  const wantsStateForTaskRole =
    !!stateProvider &&
    needs.needsTaskRoleState &&
    options.assumeTaskRole === true &&
    roleRecordUsable;
  if (
    !needs.needsPseudoParameters &&
    !needs.needsStateResources &&
    !needs.needsEnvOrSecretSubstitution &&
    !needs.needsAssetRepoMarker &&
    !wantsStateForTaskRole
  ) {
    return {};
  }

  const ctx: EcsImageResolutionContext = {};
  if (!roleRecordUsable) ctx.ignoreStateForRoles = true;
  let stateRecordRegion: string | undefined;
  let imageRecord:
    | { region: string; realSideLogicalIds?: readonly string[] | undefined }
    | undefined;
  const accountLookup = createRunTaskAccountLookup(options);

  // Load state for a pseudo-only image Sub only if nothing else names a region: fromAsset must not
  // start reading state.
  const regionAboveRecord = canonicalizeRegion(
    options.region ?? namedEnvAwsRegion() ?? process.env['AWS_DEFAULT_REGION'] ?? candidate.region
  );
  const wantsState =
    needs.needsStateResources ||
    needs.needsEnvOrSecretSubstitution ||
    (needs.needsPseudoParameters && !regionAboveRecord) ||
    wantsStateForTaskRole;
  if (stateProvider && wantsState) {
    const loaded = await stateProvider.load(candidate.stackName, candidate.region);
    if (loaded) {
      ctx.stateResources = needs.needsEnvOrSecretSubstitution
        ? await readBackEcsTaskAttributes(stateProvider, loaded.resources, candidate, {
            target,
            shared: true,
            envOverrides: () => readEnvOverridesFile(options.envVars),
          })
        : loaded.resources;
      const provenance = stateRecordProvenance(loaded);
      if (provenance.realSideLogicalIds !== undefined) {
        ctx.stateRealSideLogicalIds = provenance.realSideLogicalIds;
      }
      stateRecordRegion = loaded.region;
      imageRecord = { region: loaded.region, realSideLogicalIds: provenance.realSideLogicalIds };
      if (needs.needsEnvOrSecretSubstitution) {
        Object.assign(ctx, await stateSsmParametersForImageContext(stateProvider, candidate));
      }
    } else {
      ctx.stateLoadFailureMessage =
        (stateProvider as { getLastLoadError?: () => string | undefined }).getLastLoadError?.() ??
        `${stateProvider.label} has no state for stack '${candidate.stackName}'`;
    }
  } else if (!stateProvider && needs.needsStateResources) {
    if (!options.imageOverride?.length) {
      logger.warn(
        'Container Image references a same-stack AWS::ECR::Repository. Pass --from-state (cdkd-deployed) or --from-cfn-stack (cdk-deployed) ' +
          'to substitute the deployed repository URI, or --image-override to build it from a local Dockerfile. ' +
          'Otherwise the run stops before any container starts.'
      );
    }
  } else if (!stateProvider && needs.needsEnvOrSecretSubstitution) {
    logger.warn(
      'Container Environment / Secrets / Command entries contain CloudFormation intrinsics (Ref / Fn::GetAtt / Fn::Sub / Fn::Join). ' +
        'Pass --from-state (cdkd-deployed) or --from-cfn-stack (cdk-deployed) to substitute them against deployed state. Without a state source Environment / Secrets entries are dropped (per-key warnings will follow) and an intrinsic Command / EntryPoint / HealthCheck.Command element refuses the run.'
    );
  }

  const wantsPseudoForEnvOrSecret = !!stateProvider && needs.needsEnvOrSecretSubstitution;
  const buildRunPseudo = async (withAccount: boolean): Promise<void> => {
    const region = canonicalizeRegion(
      regionAboveRecord ?? stateRecordRegion ?? emulatorDefaultRegion()
    );
    if (!region) {
      logger.warn(
        'Resolver references ${AWS::Region} but cdkd could not determine the target region. ' +
          'Pass --region, set AWS_REGION, or declare env.region on the CDK stack.'
      );
    }
    const accountId = withAccount
      ? await accountLookup(realAwsException('STS'), region)
      : undefined;
    const partitionAndSuffix = region ? derivePartitionAndUrlSuffix(region) : undefined;
    ctx.pseudoParameters = withDeployedStackName(
      {
        ...(accountId !== undefined && { accountId }),
        ...(region !== undefined && { region }),
        ...(partitionAndSuffix && {
          partition: partitionAndSuffix.partition,
          urlSuffix: partitionAndSuffix.urlSuffix,
        }),
      },
      options,
      candidate.stackName
    );
  };
  if (needs.needsPseudoParameters || wantsPseudoForEnvOrSecret) {
    await buildRunPseudo(needs.needsAccountId || wantsPseudoForEnvOrSecret);
  }

  if (imageRecord && ctx.stateResources) {
    ctx.imagePseudoParameters = await imagePseudoParametersForTask({
      candidate,
      target,
      stateResources: ctx.stateResources,
      recordRegion: imageRecord.region,
      realSideLogicalIds: imageRecord.realSideLogicalIds,
      options,
      lookup: accountLookup,
      runPseudo: ctx.pseudoParameters,
    });
    if (!ctx.pseudoParameters?.accountId && runTaskFallsBackToRunPseudo(candidate, target, ctx)) {
      await buildRunPseudo(true);
    }
  }

  if (needs.needsAssetRepoMarker && options.fromState) {
    const containerRepo = await loadBootstrapContainerRepo(candidate.region, {
      statePrefix: options.statePrefix,
      ...(options.stackRegion !== undefined && { stackRegion: options.stackRegion }),
      ...(options.rawStackRegion !== undefined && { rawStackRegion: options.rawStackRegion }),
      ...(options.rawEnvRegion !== undefined && { rawEnvRegion: options.rawEnvRegion }),
      ...(options.stateBucket !== undefined && { stateBucket: options.stateBucket }),
      ...(options.region !== undefined && { region: options.region }),
      ...(options.profile !== undefined && { profile: options.profile }),
      logPrefix: '--from-state',
    });
    if (containerRepo !== undefined) {
      ctx.cdkAssetContainerRepo = containerRepo;
    }
  }

  return {
    context: ctx,
    ...(stateRecordRegion !== undefined && { stateRecordRegion }),
    accountLookup,
  };
}

/**
 * Whether the state record's IAM roles are the WRONG side for
 * `--assume-task-role` (go-to-k/cdkd#6189): in AWS Emulator mixed mode the role
 * is assumed in real AWS (`planTaskRoleCredentials`), while the record's IAM
 * resources are the emulator's unless `Parameters` marks IAM as a `"real-aws"`
 * exception. The record would then name an emulator role to real STS.
 *
 * @internal exported for unit tests.
 */
export function taskRoleRecordIsEmulatorSide(): boolean {
  return stateRoleRecordIsEmulatorSide();
}

/**
 * The stack whose state feeds `--from-state` / `--from-cfn-stack`, chosen by
 * the SAME rule `resolveEcsTaskTarget` resolves the task with: a path-form
 * target's longest display-path prefix first, so a Stage stack's target does
 * not name the Stage id here while the resolver finds the task (which ran the
 * task with no state source, silently -- go-to-k/cdkd#3953).
 *
 * @internal exported for unit tests.
 */
export function pickCandidateStack(
  parsed: { stackPattern: string | null; isPath: boolean; pathOrId: string },
  target: string,
  stacks: StackInfo[]
): StackInfo | undefined {
  const picked = pickNamedCandidateStack(parsed, target, stacks);
  return picked && nestedOwnerOfLogicalId(parsed, picked, stacks);
}

function pickNamedCandidateStack(
  parsed: { stackPattern: string | null; isPath: boolean; pathOrId: string },
  target: string,
  stacks: StackInfo[]
): StackInfo | undefined {
  const byPrefix = stackForPathFormTarget(parsed, target, stacks);
  if (byPrefix) return byPrefix;
  const { stackPattern } = parsed;
  if (stackPattern === null) {
    const top = stacks.filter((s) => s.nestedStack === undefined);
    if (top.length === 1) return top[0];
    return undefined;
  }
  // Dedupe by identity: two Stage stacks sharing a physical name are not unique.
  const matched = matchStacks(stacks, [stackPattern], { dedupe: 'identity' });
  if (matched.length === 1) return matched[0];
  return undefined;
}
