import type { FSxFileSystemProvider } from '../fsx-filesystem-provider.js';
import { FSxClient } from '@aws-sdk/client-fsx';
import { describeAwsFailure, describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markRedactedCause, relayedNameCollision } from '../../../deployment/retryable-errors.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';

/**
 * AWS's failure reason goes to debug and `cause` only; `build` runs twice, so keep it side-effect
 * free.
 */
export function wrapStatusReasonError(
  this: FSxFileSystemProvider,
  mask: MaskerFn | undefined,
  message: string | undefined,
  build: (text: string, cause: Error | undefined) => ProvisioningError
): ProvisioningError {
  const text = describeAwsStatusReason({ message }, 'no failure details reported');
  if (!text.redacted) return build(text.detail, undefined);
  const m = maskerOrIdentity(mask);
  const cause = new Error(text.detail);
  this.logger.debug(m(build(m(text.detail), cause).message));
  return markRedactedCause(build(m(text.summary), cause));
}

// AWS error text can name the caller's ARN: debug only, never in the thrown message. `build` runs
// twice; keep it side-effect free.
export function wrapCaughtError(
  this: FSxFileSystemProvider,
  mask: MaskerFn | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!(error instanceof Error) || !failure.redacted) return build(failure.detail);
  const m = maskerOrIdentity(mask);
  this.logger.debug(m(build(m(failure.detail)).message));
  return markRedactedCause(build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`));
}

/** Warn names only the error class: AWS text can carry the caller's role ARN. */
export function cleanupFailureText(
  this: FSxFileSystemProvider,
  head: string,
  error: unknown,
  mask: MaskerFn | undefined
): string {
  const m = maskerOrIdentity(mask);
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return m(failure.detail);
  this.logger.debug(m(`${head}${m(failure.detail)}`));
  return m(failure.summary);
}

export function getClient(this: FSxFileSystemProvider): FSxClient {
  if (!this.client) {
    this.client = new FSxClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.client;
}
