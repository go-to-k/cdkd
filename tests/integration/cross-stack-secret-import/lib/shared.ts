/**
 * Keep in sync with verify.sh. No literal may contain the secret plaintext or be contained in it:
 * verify.sh greps the consumer's whole state file for it.
 */

/**
 * A literal name: an account token would render the dynamic reference as `Fn::Join`, not a plain
 * string.
 */
export const SECRET_NAME = 'cdkd-crossstack-secret-import';

export const SECRET_JSON_FIELD = 'password';

export const EXPORT_NAME = 'CdkdCrossStackSecretPassword';

export const PARAMETER_NAME = '/cdkd-integ/cross-stack-secret-import/imported-secret';

/**
 * Never a real credential: it is read back in the clear. The run id stops a stale parameter
 * passing.
 */
export function integSecretPlaintext(): string {
  const runId = process.env['CDKD_INTEG_RUN_ID'] ?? 'local';
  return `integ-1934-${runId}`;
}

/** Must differ from the password: the queue name is stored in plaintext by design. */
export const SECRET_QUEUE_FIELD = 'queue';

export function integQueueName(): string {
  const runId = process.env['CDKD_INTEG_RUN_ID'] ?? 'local';
  return `integ-1934q-${runId}`;
}

export const QUEUE_URL_EXPORT_NAME = 'CdkdCrossStackSecretQueueUrl';

export const SECRET_PROMO_QUEUE_FIELD = 'pqueue';

export const PROMO_QUEUE_ARN_EXPORT_NAME = 'CdkdCrossStackPromoQueueArn';

export const PROMO_PARAMETER_NAME = '/cdkd-integ/cross-stack-secret-import/promo-import-reader';

export const PROMO_BLOCKED_PARAMETER_NAME = `${PROMO_PARAMETER_NAME}-blocked`;

export const REEXPORT_NAME = 'CdkdCrossStackSecretReexport';

export const CHAIN_PARAMETER_NAME = '/cdkd-integ/cross-stack-secret-import/chained-secret';

export const CONDITIONAL_EXPORT_NAME = 'CdkdCrossStackConditionalSecret';

export const CONDITIONAL_PLAIN_VALUE = 'crossstack-conditional-plain-branch';

export const TAKEN_CONDITIONAL_EXPORT_NAME = 'CdkdCrossStackConditionalTakenSecret';

/**
 * Must contain no `{{resolve:`, or a both-arms scan would pass the negative control for the wrong
 * reason.
 */
export const TAKEN_CONDITIONAL_DECOY_VALUE = 'crossstack-conditional-decoy-branch';
