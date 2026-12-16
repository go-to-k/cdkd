import { getLogger } from '../../../utils/logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { describeLocalAwsFailureForWarn } from '../../../utils/local-aws-failure.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import { imageRecordIsRealSide } from '../../../local/local-aws-wiring.js';
import {
  buildImageRepoPseudoParameters,
  templateTaskImages,
} from '../../../local/image-repo-pseudo.js';
import type { EcsImageResolutionContext } from '../../../local/ecs-task-resolver.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import type { LocalRunTaskOptions } from './types.js';
import { resolveStackAccountId } from './stack-account.js';

/**
 * The pseudo parameters each same-stack repository image of `candidate`'s
 * tasks builds with (go-to-k/cdkd#8440): the loaded record's region, and the
 * account of the side the record was read from, asked only when an image
 * needs it (`src/local/image-repo-pseudo.ts`).
 */
export async function imagePseudoParametersForTask(
  candidate: StackInfo,
  stateResources: NonNullable<EcsImageResolutionContext['stateResources']>,
  recordRegion: string,
  realSideLogicalIds: readonly string[] | undefined,
  options: Pick<LocalRunTaskOptions, 'profile' | 'fromState' | 'fromCfnStack'>
): Promise<NonNullable<EcsImageResolutionContext['imagePseudoParameters']>> {
  const resources = candidate.template.Resources ?? {};
  return buildImageRepoPseudoParameters({
    images: templateTaskImages(resources),
    resources,
    stateResources,
    recordRegion: canonicalizeRegion(recordRegion),
    realAwsFor: (lid) => imageRecordIsRealSide(lid, realSideLogicalIds),
    lookupAccount: async (realAws, region) => {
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
          safeMsg`A same-stack ECR repository image needs \${AWS::AccountId} but STS GetCallerIdentity failed: ${describeLocalAwsFailureForWarn(err, 'STS GetCallerIdentity')}. ` +
            'Its image URI cannot be built.'
        );
        return undefined;
      }
    },
  });
}
