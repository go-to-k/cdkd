import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { isThrottlingError, isTransientServerError } from '../../deployment/retryable-errors.js';
import { reportedCreatedResource } from '../created-resource-sink.js';
import type { MaskedLogSinks } from '../masked-retry-logger.js';

export function isEntityAlreadyExists(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'EntityAlreadyExistsException';
}

export interface LeftByThisCreateQuery<T> {
  readonly logicalId: string;
  readonly resourceType: string;
  readonly noun: string;
  readonly displayName: string;
  readonly createError: unknown;
  readonly namesThisEntity: (reportedPhysicalId: string) => boolean;
  readonly read: (reportedPhysicalId: string) => Promise<T | undefined>;
  readonly identityOf: (entity: T | undefined) => string | undefined;
  readonly log: MaskedLogSinks;
}

/**
 * Proof is the create-reported unique id matching the live one, never name or ARN; each caller's
 * wiring must be safe to repeat.
 */
export async function iamEntityLeftByThisCreate<T>(
  query: LeftByThisCreateQuery<T>
): Promise<T | undefined> {
  const { logicalId, resourceType, noun, displayName, createError, log } = query;
  if (!isEntityAlreadyExists(createError)) return undefined;
  const report = reportedCreatedResource(logicalId, resourceType);
  if (report?.createdResourceIdentity === undefined || !query.namesThisEntity(report.physicalId)) {
    return undefined;
  }
  const { value: v } = log;
  let entity: T | undefined;
  try {
    entity = await query.read(report.physicalId);
  } catch (probeError) {
    if (isThrottlingError(probeError) || isTransientServerError(probeError)) throw probeError;
    log.debug(
      `IAM ${noun} ${logicalId}: could not read ${v(displayName)} to identify it: ${v(describeAwsFailure(probeError).detail)}`
    );
    return undefined;
  }
  if (query.identityOf(entity) !== report.createdResourceIdentity) {
    log.warn(
      `IAM ${noun} ${logicalId}: ${v(displayName)} is not the ${noun} an earlier attempt of this create made, so it is left untouched. Do not delete it unless you know it is yours, whatever the failure below suggests.`
    );
    return undefined;
  }
  log.warn(
    `IAM ${noun} ${logicalId}: finishing ${v(displayName)}, the ${noun} an earlier attempt of this create made and could not delete. No manual deletion is needed if this create succeeds.`
  );
  return entity;
}
