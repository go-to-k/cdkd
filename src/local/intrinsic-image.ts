import type { PseudoParameters } from 'cdk-local';
import { pseudoParameterBag } from '../deployment/intrinsic-resolver/pseudo-parameter-values.js';

export {
  formatSameStackRepoGap,
  substituteImagePlaceholders,
  tryResolveImageFnJoin,
  type ImageResolutionContext,
} from 'cdk-local/internal';

/** cdk-local echoes its input into `${AWS::Region}` unfolded, so the bag comes from cdkd's values. */
export function derivePseudoParametersFromRegion(
  region: string | undefined,
  accountId?: string
): PseudoParameters | undefined {
  if (!region) return undefined;
  return pseudoParameterBag({ region, accountId });
}
