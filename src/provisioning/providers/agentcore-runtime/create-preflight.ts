import type { CreateContext } from '../../../types/resource.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { CfnTagEntry } from '../../tag-list.js';
import type { AgentCoreRuntimeProvider } from '../agentcore-runtime-provider.js';
import { desiredRuntimeTags } from './shared.js';
import { refuseEmptyRuntimeStructs } from './empty-structs.js';

/**
 * `create()`'s pre-flight: every check it makes on the bag before any AWS
 * call, and the reads the create then uses. It makes no call, so a
 * destroy-then-create replacement runs it BEFORE deleting the old runtime
 * (`refuseCreate`, go-to-k/cdkd#7627).
 */
export function createPreflight(
  this: AgentCoreRuntimeProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { agentRuntimeName: string; roleArn: string; desiredTags: CfnTagEntry[] } {
  const agentRuntimeName = properties['AgentRuntimeName'] as string;
  if (!agentRuntimeName) {
    throw new ProvisioningError(
      `AgentRuntimeName is required for ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const roleArn = properties['RoleArn'] as string;
  if (!roleArn) {
    throw new ProvisioningError(`RoleArn is required for ${logicalId}`, resourceType, logicalId);
  }

  // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
  const desiredTags = desiredRuntimeTags(properties['Tags'], resourceType, logicalId);
  // go-to-k/cdkd#7921: an empty struct CloudFormation refuses. A state
  // replay warns and sends what the record was deployed with.
  refuseEmptyRuntimeStructs(
    properties,
    resourceType,
    logicalId,
    undefined,
    context?.replayingState === true ? 'replay' : 'template',
    (message) => this.logger.warn(message)
  );
  return { agentRuntimeName, roleArn, desiredTags };
}
