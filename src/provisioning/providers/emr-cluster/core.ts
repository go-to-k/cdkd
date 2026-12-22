import type { EMRClusterProvider } from '../emr-cluster-provider.js';
import { EMRClient } from '@aws-sdk/client-emr';
import { describeAwsFailure, describeAwsStatusReason } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markRedactedCause, relayedNameCollision } from '../../../deployment/retryable-errors.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';

/**
 * AWS state reasons can name role ARNs: keep the text out of the message. `build` runs twice and
 * must thread `cause`.
 */
export function wrapStatusReasonError(
  this: EMRClusterProvider,
  mask: MaskerFn | undefined,
  reason: { code?: string | undefined; message?: string | undefined } | undefined,
  fallback: string,
  build: (text: string, cause: Error | undefined) => ProvisioningError
): ProvisioningError {
  const text = describeAwsStatusReason(reason, fallback);
  if (!text.redacted) return build(text.detail, undefined);
  const m = maskerOrIdentity(mask);
  const cause = new Error(text.detail);
  this.logger.debug(m(build(m(text.detail), cause).message));
  return markRedactedCause(build(m(text.summary), cause));
}

// AWS error text can name role ARNs and is persisted: keep it out of the message. `build` runs
// twice, so no side effects.
export function wrapCaughtError(
  this: EMRClusterProvider,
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

/** AWS error text names the caller's role ARN: only its class at warn, full text masked at debug. */
export function cleanupFailureText(
  this: EMRClusterProvider,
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

export function getClient(this: EMRClusterProvider): EMRClient {
  if (!this.client) {
    this.client = new EMRClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.client;
}

export function getCreateClient(this: EMRClusterProvider): EMRClient {
  if (!this.createClient) {
    this.createClient = withoutServerErrorRetries(
      new EMRClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      })
    );
  }
  return this.createClient;
}
