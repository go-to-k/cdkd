import { CloudControlOperationFailedError } from '../../src/provisioning/cloud-control-provider.js';

/**
 * isNameCollisionErrorFrom credits "already exists" only off an error with $metadata, so a flat
 * Error will not do.
 */
export function awsSdkError(message: string, name = 'ResourceConflictException'): Error {
  const error = new Error(message);
  error.name = name;
  Object.assign(error, { $metadata: { httpStatusCode: 400, requestId: 'req-test' } });
  return error;
}

export function relayedAwsSdkError(message: string, name = 'ResourceConflictException'): Error {
  return new Error(message, { cause: awsSdkError(message, name) });
}

export function ccAlreadyExistsError(message: string, resourceType = 'AWS::Test::Thing'): Error {
  const logicalId = /^CREATE failed for ([^:]+):/.exec(message)?.[1] ?? 'Unknown';
  return new CloudControlOperationFailedError(
    message,
    resourceType,
    logicalId,
    undefined,
    'AlreadyExists',
    'CREATE'
  );
}
