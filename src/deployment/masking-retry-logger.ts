import type { RetryLogger } from './retry.js';
import { maskSecretsInText, type RecordedSecretValues } from './secret-redaction.js';

export interface MaskableRetryLogSink {
  debug(message: string): void;
  warn(message: string): void;
}

export function maskingRetryLogger(
  logger: MaskableRetryLogSink,
  secrets: RecordedSecretValues
): RetryLogger {
  return {
    debug: (msg) => logger.debug(maskSecretsInText(msg, secrets)),
    warn: (msg) => logger.warn(maskSecretsInText(msg, secrets)),
  };
}
