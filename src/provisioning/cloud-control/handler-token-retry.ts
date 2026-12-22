import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { waitUnlessInterrupted } from './handler-settle.js';

/**
 * Types whose Cloud Control update handler refuses its own credentials at random: the request was
 * accepted with the caller's, and the same patch succeeds 5 to 15 s later (measured, 5 of 31 updates
 * that change only the name). Add a type only with such a measurement.
 */
const TYPES: ReadonlySet<string> = new Set(['AWS::GlobalAccelerator::CrossAccountAttachment']);
/** The handler fails for some seconds: one re-send at once failed too. */
const DELAYS_MS = [5_000, 10_000, 20_000];

/** A failure of the caller's own credentials carries no handler code, so it is never retried. */
function handlerTokenRefused(error: unknown): boolean {
  const { ccErrorCode, message } = (error ?? {}) as { ccErrorCode?: unknown; message?: unknown };
  return (
    ccErrorCode === 'GeneralServiceException' &&
    typeof message === 'string' &&
    message.includes('Error Code: UnrecognizedClientException')
  );
}

/** Updates only: a create that failed this way can have made the resource. */
export async function retryHandlerToken<T>(
  resourceType: string,
  send: () => Promise<T>,
  options: { sleep: (ms: number) => Promise<void>; debug: (message: string) => void }
): Promise<T> {
  if (!TYPES.has(resourceType)) return send();
  let refusal: unknown;
  for (let attempt = 0; ; attempt++) {
    throwIfDeadlineExpired(refusal);
    try {
      return await send();
    } catch (error) {
      const delay = DELAYS_MS[attempt];
      if (delay === undefined || !handlerTokenRefused(error)) throw error;
      refusal = error;
      options.debug(
        `${resourceType}: the update handler refused its own credentials; sending the update again in ${delay / 1000}s (go-to-k/cdkd#8876)`
      );
      // The provider's sleep throws its own error when the deadline passes; report the handler's.
      const waited = await waitUnlessInterrupted(options.sleep, delay, 'the update retry').catch(
        () => false
      );
      if (!waited) {
        throwIfDeadlineExpired(error);
        throw error;
      }
    }
  }
}
