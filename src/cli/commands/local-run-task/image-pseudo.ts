import { getLogger } from '../../../utils/logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeLocalAwsFailureForWarn } from '../../../utils/local-aws-failure.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import {
  imageRecordIsRealSide,
  imageRecordOnRunSide,
  realAwsException,
} from '../../../local/local-aws-wiring.js';
import {
  buildImageRepoPseudoParameters,
  imageRepositoryReference,
  ownImagePseudoParameters,
  memoizeAccountLookup,
  templateTaskImages,
} from '../../../local/image-repo-pseudo.js';
import {
  ecsTaskLogicalIdInStack,
  type EcsImageResolutionContext,
} from '../../../local/ecs-task-resolver.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import { legacyStackNeedsPseudoParameters } from '../../../local/ecs-task-resolver/needs.js';
import { withDeployedStackName } from '../local-state-source.js';
import type { LocalRunTaskOptions } from './types.js';
import { resolveStackAccountId } from './stack-account.js';

type AccountOptions = Pick<LocalRunTaskOptions, 'profile' | 'fromState' | 'fromCfnStack'>;

export type RunTaskAccountLookup = (
  realAws: boolean,
  region: string | undefined
) => Promise<string | undefined>;

export function createRunTaskAccountLookup(options: AccountOptions): RunTaskAccountLookup {
  return memoizeAccountLookup(async (realAws, region) => {
    try {
      return await resolveStackAccountId({
        region,
        profile: options.profile,
        fromState: options.fromState,
        fromCfnStack: options.fromCfnStack,
        realAws,
      });
    } catch (err) {
      getLogger().warn(
        safeMsg`Resolver needs \${AWS::AccountId} but STS GetCallerIdentity failed: ${describeLocalAwsFailureForWarn(err, 'STS GetCallerIdentity')}. ` +
          'Substitution will be skipped: affected env / secret entries will be dropped with per-key warnings, and a same-stack ECR repository image URI cannot be built.'
      );
      return undefined;
    }
  });
}

export async function imagePseudoParametersForTask(args: {
  candidate: StackInfo;
  target: string | undefined;
  stateResources: NonNullable<EcsImageResolutionContext['stateResources']>;
  recordRegion: string;
  realSideLogicalIds: readonly string[] | undefined;
  options: AccountOptions;
  lookup: RunTaskAccountLookup;
  runPseudo: EcsImageResolutionContext['pseudoParameters'];
}): Promise<NonNullable<EcsImageResolutionContext['imagePseudoParameters']>> {
  const { candidate, target, options, runPseudo } = args;
  const resources = candidate.template.Resources ?? {};
  return buildImageRepoPseudoParameters({
    images: templateTaskImages(
      resources,
      target === undefined ? undefined : ecsTaskLogicalIdInStack(target, candidate)
    ),
    resources,
    stateResources: args.stateResources,
    recordRegion: canonicalizeRegion(args.recordRegion),
    realAwsFor: (lid) => imageRecordIsRealSide(lid, args.realSideLogicalIds),
    run: { pseudo: runPseudo, side: realAwsException('STS') },
    lookupAccount: args.lookup,
    stackName: withDeployedStackName(undefined, options, candidate.stackName).stackName,
    consumer: 'run-task',
  });
}

export function runTaskFallsBackToRunPseudo(
  candidate: StackInfo,
  target: string | undefined,
  context: EcsImageResolutionContext
): boolean {
  const resources = candidate.template.Resources ?? {};
  const images = templateTaskImages(
    resources,
    target === undefined ? undefined : ecsTaskLogicalIdInStack(target, candidate)
  );
  if (!legacyStackNeedsPseudoParameters(candidate)) return false;
  return images.some((image) => {
    const ref = imageRepositoryReference(image, resources, 'run-task', context.stateResources);
    return (
      ref !== undefined &&
      imageRecordOnRunSide(ref.repoLogicalId, context.stateRealSideLogicalIds) &&
      ownImagePseudoParameters(image, resources, 'run-task', context) === undefined
    );
  });
}
