import { ProvisioningError } from '../../utils/error-handler.js';
import { replayWarn, requireConfigString } from '../config-shape.js';
import type { MaskedLogSinks } from '../masked-retry-logger.js';
import type { CreateContext } from '../../types/resource.js';

/** Must make no AWS call: replacement runs it before deleting the old key. */
export function accessKeyCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks,
  context: CreateContext | undefined
): { userName: string; status: string } {
  const userName = properties['UserName'] as string | undefined;
  if (!userName) {
    throw new ProvisioningError(
      `AccessKey ${logicalId} requires UserName`,
      resourceType,
      logicalId
    );
  }
  const status = requireConfigString(
    properties['Status'],
    'Active',
    'AWS::IAM::AccessKey Status',
    replayWarn(log, context)
  );
  return { userName, status };
}
