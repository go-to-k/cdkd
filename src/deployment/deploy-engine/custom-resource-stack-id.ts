import type { DeployEngine } from '../deploy-engine.js';
import { isCustomResourceType } from '../../provisioning/custom-resource-secure-references.js';
import { stackIdArn } from '../intrinsic-resolver/stack-id-arn.js';

/**
 * go-to-k/cdkd#7400: the request `StackId` a custom resource CREATED by this
 * deploy is sent: this stack's `AWS::StackId` as a template would resolve it
 * now (one shared builder, `stackIdArn`), so two stacks sharing a logical id
 * get two values, as under CloudFormation. Handed as
 * `CreateContext.customResourceStackId` and recorded as the record's
 * `customResourceStackId`; never recomputed for that resource afterwards.
 *
 * `undefined` for any other type. A refusal propagates and fails the create
 * before anything is sent, as `Ref: AWS::StackId` does: STS unable to name the
 * account (`AccountIdUnavailableError`, with its remedy, issue #1730) or a
 * damaged instance-id marker. Never a fallback to the legacy value: a failed
 * lookup is not cached, so the provider's own could succeed moments later and
 * create the resource under the shared per-logical-id value for good. The
 * account lookup is cached per process on success: no AWS call on an ordinary
 * deploy past the first.
 */
export async function customResourceStackIdFor(
  engine: Pick<DeployEngine, 'resolver' | 'runStackIdTail' | 'signalReceiverStackId'>,
  resourceType: string,
  stackName: string
): Promise<string | undefined> {
  if (!isCustomResourceType(resourceType)) return undefined;
  return stackIdArn(engine.resolver.resolverRegion, {
    stackName,
    stackIdTail: () => engine.runStackIdTail?.(),
    stackIdOverride: () => engine.signalReceiverStackId,
  });
}
