import {
  CloudControlOperationFailedError,
  mayHaveMadeResource,
} from '../../provisioning/cloud-control/shared.js';
import { isWaitAbandonedError } from '../../provisioning/wait-abandoned.js';
import { speaksOfPermission } from './fresh-principal-provenance.js';
import { isNameCollisionError, NAME_COLLISION_ERROR_NAMES } from './name-collision.js';
import { isAmbiguousCcHandlerErrorCode, isThrottleRefusal } from './transient.js';

const MAX_CAUSE_CHAIN_DEPTH = 10;

/** Handler error codes that name a cause other than the state of another resource. */
const OTHER_CAUSE_CODES: ReadonlySet<string> = new Set([
  'AccessDenied',
  'AlreadyExists',
  'InvalidCredentials',
  'NotUpdatable',
  'ServiceLimitExceeded',
]);

/**
 * A failed create that named a resource was cleaned up, except one that ended in a conflict.
 * GeneralServiceException without a name counts as a refusal: handlers relay EC2's own with it.
 */
function mayLeaveResource(error: CloudControlOperationFailedError): boolean {
  if (error.ccOperation !== 'CREATE') return false;
  if (error.physicalId) return error.ccErrorCode === 'ResourceConflict';
  return (
    mayHaveMadeResource(error) ||
    (error.ccErrorCode !== 'GeneralServiceException' &&
      isAmbiguousCcHandlerErrorCode(error.ccErrorCode))
  );
}

/**
 * AWS refused the call, made nothing that is still there, and named no cause that the state of
 * another resource cannot explain. The wording is not read for a type or a state: no list of them
 * would be complete.
 */
export function mayClearOnceUpstreamIsReady(error: unknown, classifyText: string): boolean {
  if (
    isWaitAbandonedError(error) ||
    isThrottleRefusal(error) ||
    isNameCollisionError(classifyText) ||
    speaksOfPermission(error)
  ) {
    return false;
  }
  let refused = false;
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && current !== null && typeof current === 'object';
    depth++
  ) {
    if (current instanceof CloudControlOperationFailedError) {
      if (OTHER_CAUSE_CODES.has(current.ccErrorCode ?? '') || mayLeaveResource(current)) {
        return false;
      }
      refused = true;
    }
    const { name, message } = current as { name?: unknown; message?: unknown };
    if (
      NAME_COLLISION_ERROR_NAMES.has(String(name)) ||
      (typeof message === 'string' && isNameCollisionError(message))
    ) {
      return false;
    }
    const status = (current as { $metadata?: { httpStatusCode?: unknown } }).$metadata
      ?.httpStatusCode;
    if (status === 401 || status === 403) return false;
    if (typeof status === 'number' && status >= 400 && status < 500) refused = true;
    current = (current as { cause?: unknown }).cause;
  }
  return refused;
}
