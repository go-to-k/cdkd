import { safeMsg } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { grantSentence } from '../../deploy-value-equality.js';
import { markNonRetryable } from '../../retryable-errors.js';

type Denied = Parameters<typeof grantSentence>[0];

export const createOnlyReadFailed = (
  logicalId: string,
  path: string,
  denied: Denied | undefined
): Error =>
  markNonRetryable(
    new CdkdError(
      denied !== undefined
        ? safeMsg`${logicalId}.${path} is a create-only property a NoEcho parameter feeds, and reading the resource back from AWS to compare it failed. cdkd does not replace a resource on a failed read. ${grantSentence(denied)} the deploy.`
        : safeMsg`${logicalId}.${path} is a create-only property a NoEcho parameter feeds, and reading the resource back from AWS to compare it failed. cdkd does not replace a resource on a failed read: re-run the deploy.`,
      'NOECHO_READBACK_FAILED'
    )
  );

export const createOnlyUnconfirmed = (
  logicalId: string,
  path: string,
  why: string,
  staleOnly: boolean
): string =>
  staleOnly
    ? safeMsg`${logicalId}.${path} is a create-only property whose recorded value is only the NoEcho mask, and cdkd cannot confirm AWS holds its current value (${why}). It is not replaced, so a change to that value is not applied: to apply one, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId}.`
    : safeMsg`${logicalId}.${path} is a create-only property fed by a NoEcho parameter, and cdkd cannot confirm AWS holds its current value (${why}). It is not replaced, so a change to that value is not applied: to apply one, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId}.`;

export const createOnlySameSecret = (logicalId: string, path: string, why: string): string =>
  safeMsg`${logicalId}.${path} is a create-only property written from the same secret as before, and AWS could not confirm its value (${why}). It is not replaced: if the secret was rotated, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId} to apply the new value.`;
