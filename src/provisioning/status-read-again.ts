import { endWaitIfInterrupted } from './interrupt-watch.js';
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

const TRANSIENT_READ_NAMES: ReadonlySet<string> = new Set([
  'InternalServerError',
  'InternalServerException',
  'TimeoutError',
]);

/**
 * Also a server failure known by name alone. Never AWS's text: a refusal quotes the caller's own
 * names, and `CodePipelineDeployRole` holds `EPIPE`.
 */
export function isTransientReadFailureByName(error: unknown): boolean {
  return (
    isTransientReadFailure(error) ||
    (error instanceof Error && TRANSIENT_READ_NAMES.has(error.name))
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
  /** `undefined` when AWS did not answer for now; any other error is thrown. */
  next<T extends NonNullable<unknown> | null>(read: () => Promise<T>): Promise<T | undefined>;
  /** For a read whose own `undefined` means gone: `answer` then holds it. */
  answer<T>(read: () => Promise<T>): Promise<{ readonly value: T } | undefined>;
  /** `failedReadNote` of the latest read: empty when it was answered. */
  note(): string;
}

/**
 * What a Ctrl-C does at an unanswered read. `finishes`: an undo, a restore, a clean-up, or the
 * wait after an accepted delete, whose caller still has something to send or to report.
 */
export type OnInterrupt = 'ends-on-interrupt' | 'finishes';

/** The status reads of one bounded wait, which keeps its own limit, deadline and pause. */
export function waitReads(
  logger: { debug(message: string): void },
  what: string,
  onInterrupt: OnInterrupt,
  mask: (text: string) => string = (text) => text
): WaitReads {
  const sink = { debug: (message: string) => logger.debug(mask(message)) };
  let failure: unknown;
  const answer = async <T>(read: () => Promise<T>): Promise<{ readonly value: T } | undefined> => {
    try {
      const value = await read();
      failure = undefined;
      return { value };
    } catch (error) {
      failure = undefined;
      if (!readsStatusAgain(error, sink, what)) throw error;
      if (onInterrupt === 'ends-on-interrupt') endWaitIfInterrupted(what);
      failure = error;
      return undefined;
    }
  };
  return {
    next: async (read) => (await answer(read))?.value,
    answer,
    note: () => failedReadNote(failure),
  };
}
