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

const KNOWN_FAILURE_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

function failureName(error: unknown): string {
  const { name, code } = error as { name?: unknown; code?: unknown };
  const named = [name === 'Error' ? undefined : name, code].find(
    (value): value is string => typeof value === 'string' && KNOWN_FAILURE_NAME.test(value)
  );
  return named ?? 'no answer';
}

/**
 * For a wait's timeout error. Only the failure's name: AWS's text or a `cause` would make the
 * engine send the accepted write again.
 */
export function failedReadNote(error: unknown): string {
  return error === undefined ? '' : ` (last status read failed: ${failureName(error)})`;
}

/** The unanswered reads in a row of one wait whose poll keeps its own predicate. */
export interface FailedReads {
  count: number;
  error?: unknown;
}

export interface WaitReads {
  /** `undefined` with `failed` set when AWS did not answer for now; any other error is thrown. */
  next<T>(read: () => Promise<T>): Promise<T | undefined>;
  /** Whether the latest read got no answer: an `undefined` status then says nothing. */
  readonly failed: boolean;
  /** `failedReadNote` of the latest read. */
  note(): string;
}

/** The status reads of one bounded wait, which keeps its own limit, deadline and pause. */
export function waitReads(
  logger: { debug(message: string): void },
  what: string,
  mask: (text: string) => string = (text) => text
): WaitReads {
  const sink = { debug: (message: string) => logger.debug(mask(message)) };
  let failure: unknown;
  return {
    async next(read) {
      try {
        const answer = await read();
        failure = undefined;
        return answer;
      } catch (error) {
        failure = undefined;
        if (!readsStatusAgain(error, sink, what)) throw error;
        failure = error;
        return undefined;
      }
    },
    get failed() {
      return failure !== undefined;
    },
    note: () => failedReadNote(failure),
  };
}
