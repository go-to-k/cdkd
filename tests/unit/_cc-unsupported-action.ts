/**
 * Production's object graph for a synchronous Cloud Control "this type has no
 * UPDATE handler" rejection. Since issue
 * [go-to-k/cdkd#3810](https://github.com/go-to-k/cdkd/issues/3810)
 * `isUpdateUnsupportedError` reads no prose, so this shape (or the async
 * `CloudControlOperationFailedError` carrying `ccErrorCode`) is what reaches
 * the replacement fallback.
 *
 * Reconstructed from the two sources that build it rather than invented:
 *   - the AWS rejection: `aws cloudcontrol update-resource --type-name
 *     AWS::SNS::TopicPolicy` answers an error whose `name` is
 *     `UnsupportedActionException` and whose `message` is `Resource type
 *     AWS::SNS::TopicPolicy does not support UPDATE action` — the name is NOT
 *     repeated inside the message (re-measured in go-to-k/cdkd#8543).
 *   - the wrapper: `CloudControlProvider.handleError` interpolates
 *     `err.message` only, into its UPDATE-time "has no update handler"
 *     sentence (go-to-k/cdkd#7357), and passes the raw error as `cause`.
 *
 * Shared because every engine suite that drives the update-failure
 * replacement fallback needs it; a flat `new Error('... does not support
 * UPDATE action')` no longer reaches that fallback.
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

/** The wrapper over its named cause, as the deploy engine's catch receives it. */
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
