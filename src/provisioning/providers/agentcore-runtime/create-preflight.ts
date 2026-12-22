import type { CreateContext } from '../../../types/resource.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { CfnTagEntry } from '../../tag-list.js';
import type { AgentCoreRuntimeProvider } from '../agentcore-runtime-provider.js';
import { desiredRuntimeTags } from './shared.js';
import { refuseEmptyRuntimeStructs } from './empty-structs.js';

/**
 * Must make no AWS call: a destroy-then-create replacement runs this before deleting the old
 * runtime.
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

  const desiredTags = desiredRuntimeTags(properties['Tags'], resourceType, logicalId);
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
