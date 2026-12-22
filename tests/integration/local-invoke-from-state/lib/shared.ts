/**
 * Must match verify.sh. SECRET_NAME stays literal so the same-stack {{resolve:}} works without a
 * state flag.
 */
export const SECRET_NAME = 'cdkd-local-invoke-from-state-2056';

export const SECRET_JSON_FIELD = 'password';

export const EXPORT_NAME = 'CdkdLocalInvokeFromStateSecretPassword';

export const PRODUCER_STACK = 'CdkdLocalInvokeFromStateProducer';

/**
 * Fake, per-run value. It must share no substring with other fixture literals, since logs are
 * grepped for it.
 */
export function integSecretPlaintext(): string {
  return `itest-2056-${process.env['CDKD_INTEG_RUN_ID'] ?? 'local'}`;
}

export const SSM_PARAMETER_NAME = '/cdkd-local-invoke-from-state-6307/param';

export function integSsmParameterValue(): string {
  return `itest-6307-${process.env['CDKD_INTEG_RUN_ID'] ?? 'local'}`;
}

export function secretReference(): string {
  return `{{resolve:secretsmanager:${SECRET_NAME}:SecretString:${SECRET_JSON_FIELD}::}}`;
}
