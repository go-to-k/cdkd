import type { OutputsDeps } from './run-state.js';
import { markRedactedCause } from '../../retryable-errors.js';
import {
  maskSecretsInError,
  maskSecretsInText,
  unionOfSecretBags,
  type LiveScopePolicy,
  type RecordedSecretValues,
} from '../../secret-redaction.js';
import { describeAwsFailure, safeStringify } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';

/**
 * An export name persists no value: carrying its pairs could mark a value-pass pair conflicting
 * and lose its positioning. Only log-only needles carry.
 */
export const EXPORT_NAME_SCOPE: LiveScopePolicy = {
  pairs: 'withhold',
  'log-only': 'carry',
  'mask-only-marks': 'withhold',
  'reference-provenance': 'withhold',
  'physical-name-copies': 'withhold',
  'public-proofs': 'withhold',
  'secret-consumption': 'withhold',
  'leaf-resolutions': 'withhold',
  'cross-stack-reads': 'withhold',
};

export function handleOutputResolutionFailure(
  deps: Pick<OutputsDeps, 'options' | 'logger'>,
  error: unknown,
  outputKey: string,
  outputs: Record<string, unknown>,
  secrets: RecordedSecretValues,
  inheritedSecrets: RecordedSecretValues
): void {
  // Mask both bags in ONE pass: bag by bag, a shorter needle cuts a longer one and leaks the rest.
  const union = unionOfSecretBags([inheritedSecrets, secrets]);
  const detail = maskSecretsInText(
    error instanceof Error ? error.message || error.name : safeStringify(error),
    union
  );
  if (deps.options.strictGetAtt) {
    const cause: unknown =
      typeof error === 'string'
        ? maskSecretsInText(error, union)
        : maskSecretsInError(error, union);
    // `cause` carries the non-retryable marker; without it a parent stack retries a nested deploy
    // that cannot succeed.
    const failure = error instanceof Error ? describeAwsFailure(error) : undefined;
    const refusalText = (text: string): string =>
      safeMsg`Failed to resolve output ${outputKey} ` +
      `(--strict-getatt promotes output resolution failures to deploy errors; ` +
      safeMsg`drop the flag to skip the output instead): ${asIsMessage(text)}`;
    if (failure?.redacted === true) deps.logger.debug(refusalText(detail));
    const refusal = new Error(
      refusalText(failure?.redacted === true ? failure.summary : detail),
      cause instanceof Error || typeof cause === 'string' ? { cause } : {}
    );
    throw failure?.redacted === true && cause instanceof Error
      ? markRedactedCause(refusal)
      : refusal;
  }
  deps.logger.warn(safeMsg`Failed to resolve output ${outputKey}: ${asIsMessage(detail)}`);
  outputs[outputKey] = undefined;
}
