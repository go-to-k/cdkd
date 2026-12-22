/**
 * Keep import-free (cycle risk). Not `markNonRetryable`: an abandoned DELETE or UPDATE must stay
 * retryable.
 */

const WAIT_ABANDONED_MARKER = Symbol.for('cdkd.waitAbandoned');
const ABANDONED_REQUEST = Symbol.for('cdkd.waitAbandoned.request');

export interface AbandonedCloudControlRequest {
  requestToken: string;
  operation: 'CREATE' | 'UPDATE' | 'DELETE';
}

const MAX_CAUSE_CHAIN_DEPTH = 5;

/**
 * The reader walks the prototype chain, so mark only instances. A frozen error is returned
 * unmarked, never thrown on.
 */
export function markWaitAbandoned<E extends Error>(
  error: E,
  request?: AbandonedCloudControlRequest
): E {
  if (!Object.isExtensible(error)) return error;
  Object.defineProperty(error, WAIT_ABANDONED_MARKER, {
    value: true,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  if (request !== undefined) {
    Object.defineProperty(error, ABANDONED_REQUEST, {
      value: Object.freeze({ ...request }),
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  return error;
}

/**
 * Test before any "already gone" substring match and re-throw: an abandoned wait's message embeds
 * user-chosen ids.
 */
export function isWaitAbandonedError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current != null; depth++) {
    if ((current as Record<symbol, unknown>)[WAIT_ABANDONED_MARKER] === true) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function abandonedRequestOf(error: unknown): AbandonedCloudControlRequest | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current != null; depth++) {
    const request = (current as Record<symbol, unknown>)[ABANDONED_REQUEST];
    if (request !== undefined) return request as AbandonedCloudControlRequest;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}
