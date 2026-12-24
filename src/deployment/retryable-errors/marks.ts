import { RETRYABLE_HTTP_STATUS_CODES } from './patterns.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';

/**
 * Mirrors THROTTLING_ERROR_CODES in `@aws-sdk/service-error-classification`; most AWS throttles
 * are HTTP 400, not 429.
 */
export const THROTTLING_ERROR_NAMES: ReadonlySet<string> = new Set([
  'BandwidthLimitExceeded',
  'EC2ThrottledException',
  'LimitExceededException',
  'PriorRequestNotComplete',
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'RequestThrottled',
  'RequestThrottledException',
  'SlowDown',
  'ThrottledException',
  'Throttling',
  'ThrottlingException',
  'TooManyRequestsException',
  'TransactionInProgressException',
]);

/**
 * Terminal mark for cdkd refusals, whose interpolated values can match retry patterns. Symbol.for
 * survives duplicate modules.
 */
const NON_RETRYABLE_MARKER = Symbol.for('cdkd.nonRetryable');

/**
 * Shared by every `.cause` walk: reading text deeper than the marker walk would retry marked
 * refusals.
 */
export const MAX_CAUSE_CHAIN_DEPTH = 5;

const REDACTED_CAUSE_MARKER = Symbol.for('cdkd.redactedCause');

/**
 * Call wherever a message withholds its cause's text, and only there: classifiers then read the
 * chain.
 */
export function markRedactedCause<E extends Error>(error: E): E {
  if (!Object.isExtensible(error)) return error;
  Object.defineProperty(error, REDACTED_CAUSE_MARKER, {
    value: true,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return error;
}

/**
 * `build` must pass `error` as `cause`. Only for relayed AWS text, or a quoted user value could
 * make a refusal retryable.
 */
export function wrapMaskedAwsError<E extends Error>(
  mask: (text: string) => string,
  error: unknown,
  build: (maskedText: string) => E
): E {
  const raw = describeAwsFailure(error).detail;
  const masked = mask(raw);
  const wrapped = build(masked);
  return masked === raw ? wrapped : markRedactedCause(wrapped);
}

export function hasRedactedCause(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current != null; depth++) {
    if (typeof current === 'object' || typeof current === 'function') {
      if ((current as Record<symbol, unknown>)[REDACTED_CAUSE_MARKER] === true) return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function markNonRetryable<E extends Error>(error: E): E {
  // `E extends Error` avoids marking a prototype; a frozen error is returned unmarked rather than
  // throwing over the refusal.
  if (!Object.isExtensible(error)) return error;
  Object.defineProperty(error, NON_RETRYABLE_MARKER, {
    value: true,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return error;
}

/**
 * Wrapping a marked refusal as `cause` makes the outer error terminal too; do so only if the
 * wrapper is also terminal.
 */
export function isMarkedNonRetryable(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current != null; depth++) {
    if (typeof current === 'object' || typeof current === 'function') {
      if ((current as Record<symbol, unknown>)[NON_RETRYABLE_MARKER] === true) return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const REFUSED_FOR_GOOD_MARKER = Symbol.for('cdkd.refusedForGood');

/** AWS refuses this request on every re-send, so a rollback names the ways out, not a re-run. */
export function markRefusedForGood<E extends Error>(error: E): E {
  if (!Object.isExtensible(error)) return error;
  Object.defineProperty(error, REFUSED_FOR_GOOD_MARKER, {
    value: true,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return error;
}

export function isMarkedRefusedForGood(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current != null; depth++) {
    if (typeof current === 'object' || typeof current === 'function') {
      if ((current as Record<symbol, unknown>)[REFUSED_FOR_GOOD_MARKER] === true) return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function isThrottlingError(
  error: unknown,
  statuses: ReadonlySet<number> = RETRYABLE_HTTP_STATUS_CODES
): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current != null; depth++) {
    const name = (current as { name?: unknown }).name;
    if (typeof name === 'string' && THROTTLING_ERROR_NAMES.has(name)) return true;

    const status = (current as { $metadata?: { httpStatusCode?: number } }).$metadata
      ?.httpStatusCode;
    if (status !== undefined && statuses.has(status)) return true;

    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
