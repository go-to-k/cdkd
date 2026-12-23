import { isThrottlingError, isTransientServerError } from '../deployment/retryable-errors.js';
import { isAmbiguousSocketError } from '../deployment/retryable-errors/transient.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { safeMsg } from '../utils/display-safe.js';

const MAX_CAUSE_CHAIN_DEPTH = 10;

/** The connection never opened: `isAmbiguousSocketError` leaves these out, but a read may repeat. */
const UNSENT_SOCKET_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETDOWN',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

function isUnsentSocketError(error: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSE_CHAIN_DEPTH && typeof current === 'object' && current !== null;
    depth++
  ) {
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === 'string' && UNSENT_SOCKET_ERROR_CODES.has(code)) return true;
    current = cause;
  }
  return false;
}

export function isTransientReadFailure(error: unknown): boolean {
  return (
    isThrottlingError(error) ||
    isTransientServerError(error) ||
    isAmbiguousSocketError(error) ||
    isUnsentSocketError(error)
  );
}

/**
 * For the catch of a status read inside a bounded wait. Throwing there makes the caller send the
 * accepted write again, which AWS can refuse while the first one runs.
 */
export function readsStatusAgain(
  error: unknown,
  logger: { debug(message: string): void },
  what: string
): boolean {
  if (!isTransientReadFailure(error)) return false;
  logger.debug(
    safeMsg`${what}: a status read failed (${describeAwsFailure(error).summary}); reading again`
  );
  return true;
}
