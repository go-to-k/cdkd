import type { DeployEngine } from '../deploy-engine.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { stackIdArn } from '../intrinsic-resolver/stack-id-arn.js';
import { pseudoStackName } from '../intrinsic-resolver/functions/pseudo-parameter.js';

/**
 * No fallback on lookup failure: a later success would leave the resource on the shared legacy
 * StackId.
 */
export async function customResourceStackIdFor(
  engine: Pick<
    DeployEngine,
    'resolver' | 'runStackIdTail' | 'runResolvedStackName' | 'signalReceiverStackId'
  >,
  resourceType: string,
  stackName: string
): Promise<string | undefined> {
  if (!isCustomResourceType(resourceType)) return undefined;
  return stackIdArn(engine.resolver, {
    resolveStackName: () =>
      pseudoStackName({ stackName, resolvedStackName: () => engine.runResolvedStackName?.() }),
    stackIdTail: () => engine.runStackIdTail?.(),
    stackIdOverride: () => engine.signalReceiverStackId,
  });
}
