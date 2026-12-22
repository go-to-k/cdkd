import { isThrottlingError, isTransientServerError } from '../../deployment/retryable-errors.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  messageReadsAsAlreadyDeleted,
  REPLACEMENT_FALLBACK_NEEDLES,
} from '../already-deleted-message.js';
import { isWaitAbandonedError } from '../wait-abandoned.js';
import { markNotGone } from '../not-gone.js';
import { CloudControlOperationFailedError } from './shared.js';

/** Transport failures of the status poll; re-polling the same token is safe. */
export const POLL_TRANSPORT_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EPROTO',
  'EADDRNOTAVAIL',
]);

export const POLL_TRANSPORT_ERROR_NAMES: ReadonlySet<string> = new Set([
  'TimeoutError',
  'RequestTimeout',
  'RequestTimeoutException',
  'RequestAbortedException',
]);

export const POLL_TRANSPORT_CODE_IN_MESSAGE = new RegExp(
  `\\b(?:${[...POLL_TRANSPORT_ERROR_CODES].join('|')})\\b`
);

/** Must equal MAX_CAUSE_CHAIN_DEPTH in retryable-errors/marks.ts. */
export const POLL_CAUSE_CHAIN_DEPTH = 5;

export interface PollFailureText {
  /** Safe for user-facing or persisted output; '' when there is nothing to say. */
  readonly display: string;
  /** For logger.debug only; '' when nothing was withheld. */
  readonly detail: string;
  /** True only when text was withheld AND the cause chain carries it. */
  readonly marker: boolean;
}

export function describePollFailure(error: unknown): PollFailureText {
  if (error === undefined) return { display: '', detail: '', marker: false };

  if (!(error instanceof Error)) {
    // A non-Error rejection is withheld but still reported: `display` names only its type, never
    // the value. No marker, since nothing is threaded as `cause`.
    const other = describeAwsFailure(error);
    return { display: other.summary, detail: other.detail, marker: false };
  }

  const described = describeAwsFailure(error);

  if (!described.redacted) {
    return { display: error.message, detail: '', marker: false };
  }

  // asSdkError can yield an empty-message Error; do not render a summary pointing at nothing.
  if (error.message === '') return { display: '', detail: '', marker: false };

  return {
    display: described.summary,
    detail: described.detail,
    marker: true,
  };
}

/**
 * Fail closed. Throttles and 5xx count: aborting would let outer withRetry re-run create() and
 * duplicate the resource.
 */
export function isTransientPollFailure(error: unknown): boolean {
  if (isThrottlingError(error) || isTransientServerError(error)) return true;

  let current: unknown = error;
  for (let depth = 0; depth < POLL_CAUSE_CHAIN_DEPTH && current != null; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && POLL_TRANSPORT_ERROR_CODES.has(code)) return true;

    const name = (current as { name?: unknown }).name;
    if (typeof name === 'string' && POLL_TRANSPORT_ERROR_NAMES.has(name)) return true;

    const message = (current as { message?: unknown }).message;
    if (typeof message === 'string' && POLL_TRANSPORT_CODE_IN_MESSAGE.test(message)) return true;

    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Only for failed-CREATE remnant cleanup, never to decide a main DELETE succeeded. */
export function isNotFoundMessage(message: string): boolean {
  return /not\s*found|does\s*not\s*exist|no\s*such|non\s*existent|\bno\b[^.;:]{0,80}\bfound\b/i.test(
    message
  );
}

/**
 * Only typed signals mean gone, never message prose (it may name a missing dependency): true drops
 * the state record.
 */
export function isCcDeleteGoneError(error: unknown, volumePath: boolean): boolean {
  if (isWaitAbandonedError(error)) return false;
  if (error instanceof CloudControlOperationFailedError) {
    return error.ccOperation === 'DELETE' && error.ccErrorCode === 'NotFound';
  }
  const name = (error as { name?: unknown } | null | undefined)?.name;
  if (volumePath) return name === 'InvalidVolume.NotFound';
  return name === 'ResourceNotFoundException';
}

/** Mark kept failures not-gone, else downstream substring classifiers read them as already deleted. */
export function markNotGoneOnNeedle(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const message = error.message;
  if (
    !isWaitAbandonedError(error) &&
    (messageReadsAsAlreadyDeleted(message) ||
      messageReadsAsAlreadyDeleted(message, REPLACEMENT_FALLBACK_NEEDLES))
  ) {
    return markNotGone(error);
  }
  return error;
}
