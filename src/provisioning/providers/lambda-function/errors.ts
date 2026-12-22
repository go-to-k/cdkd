import type { LambdaFunctionProvider } from '../lambda-function-provider.js';
import { describeAwsFailure, describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import type { FunctionConfiguration } from '@aws-sdk/client-lambda';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markRedactedCause, relayedNameCollision } from '../../../deployment/retryable-errors.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { withholdWaiterPayload, LATEST_PUBLISHED } from './shared.js';

/**
 * Thrown messages are persisted, so AWS text is withheld. `build` runs twice (keep side-effect
 * free) and must thread `error` as `cause`.
 */
export function wrapMaskedError(
  this: LambdaFunctionProvider,
  log: MaskedLogSinks,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (failure.redacted) {
    this.logger.debug(log.mask(build(log.mask(failure.detail)).message));
    const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
    const wrapped = build(`${log.mask(failure.summary)}${relay}`);
    return wrapped.cause !== undefined ? markRedactedCause(wrapped) : wrapped;
  }
  const raw = failure.detail;
  const text =
    withholdWaiterPayload(error, log.mask, (line) => this.logger.debug(line))?.masked ??
    log.mask(raw);
  const wrapped = build(text);
  return text === raw ? wrapped : markRedactedCause(wrapped);
}

export function wrapStatusReasonError(
  this: LambdaFunctionProvider,
  target: { logicalId: string; resourceType: string; functionName: string },
  log: MaskedLogSinks,
  cfg: FunctionConfiguration
): ProvisioningError {
  const { logicalId, resourceType, functionName } = target;
  const head = `Lambda function ${logicalId}: ${LATEST_PUBLISHED} failed: `;
  const text = describeAwsStatusReason(
    {
      code: cfg.StateReasonCode ?? cfg.LastUpdateStatusReasonCode,
      message: cfg.StateReason ?? cfg.LastUpdateStatusReason,
    },
    'no reason given'
  );
  const build = (detail: string, cause?: Error): ProvisioningError =>
    new ProvisioningError(
      `${head}${log.mask(detail)}`,
      resourceType,
      logicalId,
      functionName,
      cause
    );
  if (!text.redacted) return build(text.summary);
  log.debug(log.mask(`${head}${text.detail}`));
  return markRedactedCause(build(text.summary, new Error(text.detail)));
}
