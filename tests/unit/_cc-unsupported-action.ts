/**
 * isUpdateUnsupportedError reads no message prose, so a flat Error does not reach the replacement
 * fallback.
 */
import { ProvisioningError } from '../../src/utils/error-handler.js';

export function ccUnsupportedActionError(resourceType: string): Error {
  const raw = new Error(`Resource type ${resourceType} does not support UPDATE action`);
  raw.name = 'UnsupportedActionException';
  return raw;
}

export function handleErrorWrapper(
  resourceType: string,
  logicalId: string,
  cause: Error,
  physicalId = 'pid-1'
): ProvisioningError {
  return new ProvisioningError(
    `Resource type ${resourceType} has no update handler in Cloud Control API, so ${logicalId} ` +
      `cannot be updated in place: every change to it needs a replacement.\n` +
      `Error: ${cause.message}`,
    resourceType,
    logicalId,
    physicalId,
    cause
  );
}

export function ccUpdateUnsupportedRejection(
  resourceType: string,
  logicalId: string,
  physicalId?: string
): ProvisioningError {
  return handleErrorWrapper(
    resourceType,
    logicalId,
    ccUnsupportedActionError(resourceType),
    physicalId
  );
}
