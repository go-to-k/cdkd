import { ProvisioningError } from '../../../utils/error-handler.js';
import type { CreateContext } from '../../../types/resource.js';

/**
 * `create()`'s pre-flight: every check it makes on the bag before any AWS
 * call; returns the parent cluster id. It makes no call, so a
 * destroy-then-create replacement runs it BEFORE removing the old group
 * (`refuseCreate`, go-to-k/cdkd#7627).
 */
export function createPreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): string {
  if (resourceType !== 'AWS::EMR::InstanceGroupConfig') {
    throw new ProvisioningError(
      `Unsupported resource type: ${resourceType}`,
      resourceType,
      logicalId
    );
  }

  const jobFlowId = properties['JobFlowId'] as string | undefined;
  if (!jobFlowId) {
    throw new ProvisioningError(
      `EMR InstanceGroupConfig ${logicalId} is missing JobFlowId (the parent cluster id)`,
      resourceType,
      logicalId
    );
  }
  return jobFlowId;
}
