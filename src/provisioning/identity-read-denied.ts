import { markNonRetryable } from '../deployment/retryable-errors.js';
import { isAccessDeniedError } from './name-lookup.js';
import { markNotGone } from './not-gone.js';
import type { DeleteContext } from './region-check.js';
import { RecordedIdentityError } from './recorded-identity.js';
import { recordNamesAnother, stateOrphanRecordRemedy } from './state-orphan-remedy.js';

/**
 * A denied identity read must never fall back to the by-name delete. No `cause` (AWS text); marked
 * not-gone since the logical id may contain NotFound.
 */
export function deniedIdentityReadRefusal(
  error: unknown,
  params: {
    label: string;
    permission: string;
    resourceType: string;
    logicalId: string;
    physicalId: string;
    context: DeleteContext | undefined;
  }
): RecordedIdentityError | undefined {
  if (!isPermissionDenial(error)) return undefined;
  const name = (error as { name?: unknown } | null | undefined)?.name;
  const { label, permission, resourceType, logicalId, physicalId, context } = params;
  const errorClass = typeof name === 'string' && /^[A-Za-z0-9]{1,64}$/.test(name) ? name : 'a 403';
  return markNotGone(
    markNonRetryable(
      new RecordedIdentityError(
        `Cannot delete ${label} ${logicalId}: AWS refused the ${permission} read cdkd makes to ` +
          `confirm it is the one cdkd created (${errorClass}), so cdkd sent no delete` +
          `${recordNamesAnother(context) ? '' : ' and kept the record'}. Allow ${permission} for the identity running cdkd (an IAM policy, ` +
          `permission boundary, SCP or VPC endpoint policy may deny it) and re-run, or, to stop ` +
          `managing it without deleting it, drop the record with ` +
          `${stateOrphanRecordRemedy(context, logicalId)}.`,
        resourceType,
        logicalId,
        physicalId
      )
    )
  );
}

export function isPermissionDenial(error: unknown): boolean {
  const name = (error as { name?: unknown } | null | undefined)?.name;
  if (typeof name === 'string' && CREDENTIAL_FAILURE_NAMES.has(name)) return false;
  return isAccessDeniedError(error);
}

/**
 * Credential and clock failures can answer 403 (RDS does) and must not be read as a permission
 * denial.
 */
const CREDENTIAL_FAILURE_NAMES: ReadonlySet<string> = new Set([
  'ExpiredToken',
  'ExpiredTokenException',
  'RequestExpired',
  'RequestTimeTooSkewed',
  'SignatureDoesNotMatch',
  'InvalidSignatureException',
  'InvalidClientTokenId',
  'UnrecognizedClientException',
  'InvalidAccessKeyId',
  'InvalidToken',
  'IncompleteSignature',
  'IncompleteSignatureException',
  'MissingAuthenticationToken',
  'MissingAuthenticationTokenException',
  'AuthFailure',
]);
