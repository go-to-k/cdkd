import type { IAMRoleProvider } from '../iam-role-provider.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';

export function isRoleName(id: string): boolean {
  return /^[\w+=,.@-]{1,64}$/.test(id);
}

export function roleIdentityToken(roleId: string | undefined): string | undefined {
  return typeof roleId === 'string' && roleId !== '' ? roleId : undefined;
}

/**
 * build runs twice: keep it side-effect free and pass error as cause. AWS text can name the
 * caller's ARN, so it goes only to debug.
 */
export function wrapMaskedError(
  this: IAMRoleProvider,
  mask: MaskerFn,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!(error instanceof Error)) return build(mask(failure.detail));
  if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
  this.logger.debug(mask(build(mask(failure.detail)).message));
  const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
  return markRedactedCause(build(`${mask(failure.summary)}${relay}`));
}
