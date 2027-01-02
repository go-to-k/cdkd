import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markWaitAbandoned } from '../wait-abandoned.js';

/** CC API schema types these as string or object, but the handler accepts only JSON strings. */
export const JSON_STRING_PROPERTIES: Record<string, Set<string>> = {
  'AWS::Events::Rule': new Set(['EventPattern']),
};

export function stringifyJsonProperties(
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  const jsonProps = JSON_STRING_PROPERTIES[resourceType];
  if (!jsonProps) return properties;

  const result = { ...properties };
  for (const key of jsonProps) {
    if (key in result && typeof result[key] === 'object' && result[key] !== null) {
      result[key] = JSON.stringify(result[key]);
    }
  }
  return result;
}

/**
 * CC API fails on null property values (an EventBridge Rule with null ScheduleExpression throws a
 * Java NPE).
 */
export function stripNullValues(obj: unknown): unknown {
  if (obj === null || obj === undefined) {
    return undefined;
  }
  if (Array.isArray(obj)) {
    return obj.map(stripNullValues).filter((v) => v !== undefined);
  }
  if (typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      const stripped = stripNullValues(value);
      if (stripped !== undefined) {
        // defineProperty so a `__proto__` key (an Omics tag key) survives.
        Object.defineProperty(result, key, {
          value: stripped,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return result;
  }
  return obj;
}

export function s3RedirectRegion(error: unknown): string | undefined {
  const e = error as
    | {
        name?: unknown;
        Region?: unknown;
        BucketRegion?: unknown;
        $metadata?: { httpStatusCode?: unknown };
        $response?: { headers?: Record<string, unknown> };
      }
    | null
    | undefined;
  if (e?.name !== 'PermanentRedirect' && e?.$metadata?.httpStatusCode !== 301) return undefined;
  for (const candidate of [
    e?.$response?.headers?.['x-amz-bucket-region'],
    e?.Region,
    e?.BucketRegion,
  ]) {
    if (typeof candidate !== 'string') continue;
    const region = canonicalizeRegion(candidate.trim());
    if (region !== undefined && /^[a-z]{2}(-[a-z]+)+-\d+$/.test(region)) return region;
  }
  return undefined;
}

/** Never clean up by identifier on `AlreadyExists`: that resource pre-existed the create. */
export class CloudControlOperationFailedError extends ProvisioningError {
  public readonly ccErrorCode: string | undefined;
  public readonly ccOperation: string;

  constructor(
    message: string,
    resourceType: string,
    logicalId: string,
    physicalId: string | undefined,
    ccErrorCode: string | undefined,
    ccOperation: string
  ) {
    super(message, resourceType, logicalId, physicalId);
    this.ccErrorCode = ccErrorCode;
    this.ccOperation = ccOperation;
    this.name = 'CloudControlOperationFailedError';
    Object.setPrototypeOf(this, CloudControlOperationFailedError.prototype);
  }
}

const namedEarlier = new WeakSet<object>();

/** A failure that names no resource, after an earlier event of the same request named one. */
export function noteNamedEarlier<E extends Error>(error: E): E {
  namedEarlier.add(error);
  return error;
}

export function mayHaveMadeResource(error: CloudControlOperationFailedError): boolean {
  return Boolean(error.physicalId) || namedEarlier.has(error);
}

const handlerTexts = new WeakMap<Error, string>();

/**
 * Kept beside the error, never on it: an enumerable field would reach logs and events with the
 * caller's ARN unmasked.
 */
export function rememberHandlerText<T extends Error>(error: T, text: string): T {
  handlerTexts.set(error, text);
  return error;
}

/** The handler's own StatusMessage. Compare it; never log or persist it. */
export function handlerTextOf(error: Error): string | undefined {
  return handlerTexts.get(error);
}

/**
 * Not a CloudControlOperationFailedError subclass: there is no handler verdict, so remnant cleanup
 * must never delete by its identifier.
 */
export class CloudControlWaitAbandonedError extends ProvisioningError {
  public readonly requestToken: string;
  public readonly ccOperation: 'CREATE' | 'UPDATE' | 'DELETE';
  public readonly lastSeenIdentifier: string | undefined;

  constructor(
    message: string,
    resourceType: string,
    logicalId: string,
    requestToken: string,
    ccOperation: 'CREATE' | 'UPDATE' | 'DELETE',
    lastSeenIdentifier: string | undefined,
    cause?: Error
  ) {
    super(message, resourceType, logicalId, lastSeenIdentifier, cause);
    this.requestToken = requestToken;
    this.ccOperation = ccOperation;
    this.lastSeenIdentifier = lastSeenIdentifier;
    this.name = 'CloudControlWaitAbandonedError';
    Object.setPrototypeOf(this, CloudControlWaitAbandonedError.prototype);
    // The marker, not message wording (names are user-chosen), stops already-deleted classifiers
    // from dropping state.
    markWaitAbandoned(this, { requestToken, operation: ccOperation });
  }
}

export type AbandonedRequestOutcome =
  | { status: 'succeeded'; identifier: string; completedAt?: number }
  | { status: 'failed'; remnant?: string }
  | { status: 'cancelled'; remnant?: string }
  | { status: 'not-found' }
  | { status: 'unresolved'; error: unknown };

export function failedOutcome(
  errorCode: string | undefined,
  identifier: string | undefined
): AbandonedRequestOutcome {
  return identifier && errorCode !== 'AlreadyExists' && errorCode !== 'ResourceConflict'
    ? { status: 'failed', remnant: identifier }
    : { status: 'failed' };
}
