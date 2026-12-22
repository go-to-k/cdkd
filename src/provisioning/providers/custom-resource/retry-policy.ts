import { LAMBDA_FUNCTION_ARN } from './lambda-waiter.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

/**
 * Matched against the handler's FAILED reason and a match re-runs its Create: keep narrower than
 * IAM_PROPAGATION_ERROR_MESSAGE_PATTERNS.
 */
export const CR_TRANSIENT_AUTHZ_SIGNALS: readonly string[] = [
  'not authorized to perform',
  'no identity-based policy allows',
  'is not in the state functionactive',
  'not in the state functionactive',
  'cannot be assumed',
  'is unable to assume',
];

/**
 * Only phrases the shared list lacks; no bare `is unable to assume`, so an explicit deny fails
 * fast. Lower-case.
 */
export const CR_THROWN_AUTHZ_EXTRA_SIGNALS: readonly string[] = [
  'no identity-based policy allows',
  'not in the state functionactive',
];

/**
 * Matched against the Lambda log tail; a match re-runs the handler, so keep narrow (no bare `403`
 * / `forbidden`).
 */
export const CR_TRANSIENT_AUTHZ_LOG_SIGNALS: readonly string[] = [
  ...CR_TRANSIENT_AUTHZ_SIGNALS,
  'an error occurred (403)',
  'accessdenied',
  'access denied',
];

export const CR_LOG_TAIL_WARN_MAX_CHARS = 2000;

/**
 * A Description with this prefix is a marker an earlier restore failed to remove, never the
 * function's own text.
 */
export const CR_RECYCLE_DESCRIPTION_PREFIX = 'cdkd: recycled for IAM-propagation retry (';

export const CR_RECYCLE_RESTORE_CONFLICT_RETRIES = 2;

export const CR_RECYCLE_RESTORE_CONFLICT_WAIT_SECONDS = 60;

/**
 * One budget for the whole recycle (both waiters and conflict waits); times
 * CR_AUTHZ_MAX_RETRIES_CEILING it must stay inside the 1h per-resource deadline.
 */
export const CR_RECYCLE_BUDGET_SECONDS = 240;

/** The SDK refuses a `maxWaitTime` not above `minDelay` (1s). */
export const CR_RECYCLE_MIN_WAIT_SECONDS = 2;

/**
 * Description is function-level, so qualified and unqualified ARNs of one function must share a
 * key.
 */
export function recycleFunctionKey(serviceToken: string): string {
  if (!LAMBDA_FUNCTION_ARN.test(serviceToken)) return serviceToken;
  return serviceToken.split(':').slice(0, 7).join(':');
}

export const CR_AUTHZ_MAX_RETRIES_DEFAULT = 2;

export const CR_AUTHZ_MAX_RETRIES_CEILING = 10;

export const CR_ERROR_CAUSE_MAX_DEPTH = 5;

export const customResourceRetryDelays = {
  sleep: (ms: number): Promise<void> => deadlineSleep(ms),
};

export const DELETE_ACCOUNT_LOOKUP_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000];

/** The trailing space is required: a handler's own `REPORT:` output is not boilerplate. */
export const CR_LOG_TAIL_BOILERPLATE =
  /^(START|END|REPORT|XRAY|INIT_START|INIT_REPORT|RESTORE_START|RESTORE_REPORT|EXTENSION) /;

export const SNS_SERVICE_TOKEN_ARN_RE = /^arn:aws[a-z0-9-]*:sns:/;
