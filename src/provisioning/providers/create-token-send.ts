import { isAmbiguousOutcomeError, isThrottlingError } from '../../deployment/retryable-errors.js';
import { noteTokenRefused } from './create-token-ledger.js';

/** Send the create of a reserved token through this, so a refused one leaves no ledger entry. */
export async function sendTokenCreate<T>(token: string, send: () => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if (madeNothing(error)) noteTokenRefused(token);
    throw error;
  }
}

/** Stricter than a 4xx: the token may already have made something, now or in an SDK retry. */
function madeNothing(error: unknown): boolean {
  if (isAmbiguousOutcomeError(error) || isThrottlingError(error)) return false;
  const { name, $metadata } = (error ?? {}) as {
    name?: unknown;
    $metadata?: { httpStatusCode?: unknown; attempts?: unknown };
  };
  const status = $metadata?.httpStatusCode;
  return (
    typeof name === 'string' &&
    name !== 'IncompatibleParameterError' &&
    !name.endsWith('AlreadyExists') &&
    ($metadata?.attempts === undefined || $metadata.attempts === 1) &&
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}
