import { canonicalizeRegion } from '../utils/aws-partition.js';
import { derivePseudoParametersFromRegion as derivePseudoParametersFromRegionUpstream } from 'cdk-local/internal';

export {
  formatSameStackRepoGap,
  substituteImagePlaceholders,
  tryResolveImageFnJoin,
  type ImageResolutionContext,
} from 'cdk-local/internal';

/**
 * Canonicalize the input region: cdk-local echoes it unfolded into `${AWS::Region}`, which
 * misspells ARNs when upper-cased.
 */
export function derivePseudoParametersFromRegion(
  region: string | undefined,
  accountId?: string
): ReturnType<typeof derivePseudoParametersFromRegionUpstream> {
  return derivePseudoParametersFromRegionUpstream(canonicalizeRegion(region), accountId);
}
