import { safeMsg } from '../utils/display-safe.js';
import { ProvisioningError } from '../utils/error-handler.js';
import { RESOURCE_NOT_FOUND, type ResourceProvider } from '../types/resource.js';
import { markNonRetryable } from './retryable-errors.js';
import { withGuardReadRetry } from './guard-read-retry.js';

export interface RestoreSourceIdentityInput {
  resourceType: string;
  logicalId: string;
  physicalId: string;
  properties: Record<string, unknown>;
  attributes: Record<string, unknown> | undefined;
  stackName: string;
  region: string;
  provider: () => ResourceProvider | undefined;
}

/**
 * Not for the rollback's reverse-replacement delete: the newer cluster's resource id postdates the
 * old record's source.
 */
export async function verifyRestoreSourceIdentity(
  input: RestoreSourceIdentityInput
): Promise<void> {
  if (input.resourceType === 'AWS::RDS::DBInstance') {
    await verifyInstancePointInTimeSource(input);
    return;
  }
  if (input.resourceType !== 'AWS::RDS::DBCluster') return;
  const source = input.properties['SourceDbClusterResourceId'];
  if (typeof source !== 'string' || source === '') return;
  const recordedValue = input.attributes?.['DBClusterResourceId'];
  const recorded =
    typeof recordedValue === 'string' && recordedValue !== '' ? recordedValue : undefined;
  const refuse = (reason: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${input.resourceType} ${input.logicalId}: ${reason}; nothing was changed.`,
        input.resourceType,
        input.logicalId,
        input.physicalId
      )
    );
  };
  let liveId: unknown;
  let failure = '';
  try {
    const provider = input.provider();
    if (provider?.import === undefined) {
      failure = 'no provider can read it';
    } else {
      const lookup = provider.import.bind(provider);
      const result = await withGuardReadRetry(
        () =>
          lookup({
            logicalId: input.logicalId,
            resourceType: input.resourceType,
            stackName: input.stackName,
            region: input.region,
            properties: {},
            knownPhysicalId: input.physicalId,
          }),
        input.logicalId
      );
      liveId = result?.attributes?.['DBClusterResourceId'];
      if (result === null) failure = 'it was not found';
    }
  } catch (error) {
    // Error class only: AWS's text can name the account and role.
    failure = `the read failed (${(error as { name?: string } | undefined)?.name ?? 'Error'})`;
  }
  const own = [recorded, typeof liveId === 'string' && liveId !== '' ? liveId : undefined];
  if (own.some((id) => id !== undefined && id.toLowerCase() === source.toLowerCase())) {
    refuse("SourceDbClusterResourceId must be another cluster's than the one this replaces");
  }
  // A recorded id can be stale, so always read live; only a failed read falls back to the recorded
  // verdict.
  if (own[1] === undefined && recorded === undefined) {
    refuse(
      `SourceDbClusterResourceId may name the cluster this replacement deletes first, and its identity could not be verified (${failure || 'no resource id was read'}). Name the source with SourceDBClusterIdentifier instead, or retry`
    );
  }
}

/** Fails closed: the delete also takes the instance's automated backups and cannot be undone. */
async function verifyInstancePointInTimeSource(input: RestoreSourceIdentityInput): Promise<void> {
  const nonEmpty = (key: string): string | undefined => {
    const value = input.properties[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const resourceId = nonEmpty('SourceDbiResourceId');
  const declaredBackups = nonEmpty('SourceDBInstanceAutomatedBackupsArn');
  const backupsRegion = declaredBackups?.split(':')[3];
  const backups =
    declaredBackups !== undefined &&
    (backupsRegion === undefined || backupsRegion === '' || backupsRegion === input.region)
      ? declaredBackups
      : undefined;
  if (resourceId === undefined && backups === undefined) return;
  const recordedValue = input.attributes?.['DbiResourceId'];
  const recorded =
    typeof recordedValue === 'string' && recordedValue !== '' ? recordedValue : undefined;
  const key = backups !== undefined ? 'SourceDBInstanceAutomatedBackupsArn' : 'SourceDbiResourceId';
  const refuse = (reason: string): never => {
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${input.resourceType} ${input.logicalId}: ${reason}; nothing was changed.`,
        input.resourceType,
        input.logicalId,
        input.physicalId
      )
    );
  };
  const unverified = (failure: string): never =>
    refuse(
      `${key} may name the DB instance this replacement deletes first, and its identity could not be verified (${failure}). Name the source with SourceDBInstanceIdentifier instead, or retry`
    );
  const provider = input.provider();
  if (provider?.resourceIdentity === undefined) {
    if (recorded !== undefined && backups === undefined) {
      if (resourceId !== undefined && resourceId.toLowerCase() === recorded.toLowerCase()) {
        refuse("SourceDbiResourceId must be another DB instance's than the one this replaces");
      }
      return;
    }
    return unverified('no provider can read it');
  }
  const bound = provider.resourceIdentity.bind(provider);
  const read: typeof bound = (id, type, context) =>
    withGuardReadRetry(() => bound(id, type, context), input.logicalId);
  const identity = async (id: string): Promise<string | typeof RESOURCE_NOT_FOUND> => {
    let answer: string | typeof RESOURCE_NOT_FOUND | undefined;
    try {
      answer = await read(id, input.resourceType, { expectedRegion: input.region });
    } catch (error) {
      // Error class only: AWS's text can name the account and role.
      return unverified(
        `the read failed (${(error as { name?: string } | undefined)?.name ?? 'Error'})`
      );
    }
    if (answer === undefined || answer === '') return unverified('no resource id was read');
    return answer;
  };
  // A recorded id can be stale, so read live too; if that read fails, the recorded verdict stands.
  let live: string | typeof RESOURCE_NOT_FOUND | undefined;
  if (recorded === undefined) {
    live = await identity(input.physicalId);
    if (live === RESOURCE_NOT_FOUND) return unverified('it was not found');
  } else {
    try {
      const answer = await read(input.physicalId, input.resourceType, {
        expectedRegion: input.region,
      });
      live = answer === '' ? undefined : answer;
    } catch {
      live = undefined;
    }
  }
  const own = [recorded, live === RESOURCE_NOT_FOUND ? undefined : live].filter(
    (id): id is string => id !== undefined
  );
  if (resourceId !== undefined && own.some((id) => id.toLowerCase() === resourceId.toLowerCase())) {
    refuse("SourceDbiResourceId must be another DB instance's than the one this replaces");
  }
  if (backups !== undefined) {
    const owner = await identity(backups);
    if (owner === RESOURCE_NOT_FOUND) {
      refuse(
        'SourceDBInstanceAutomatedBackupsArn names no automated backup this account can read, so the restore after the delete would fail'
      );
    }
    if (
      owner !== RESOURCE_NOT_FOUND &&
      own.some((id) => id.toLowerCase() === owner.toLowerCase())
    ) {
      refuse(
        "SourceDBInstanceAutomatedBackupsArn must name another DB instance's automated backups than the one this replaces"
      );
    }
  }
}
