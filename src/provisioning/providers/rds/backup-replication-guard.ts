import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { UpdateContext } from '../../../types/resource.js';
import type { RDSProvider } from '../rds-provider.js';
import { liveBackupReplicationRegions, type BackupReplicationPlan } from './instance-members.js';

// cfn-verdict: rds-backup-replication-restart-no-kms (dated in scripts/cfn-verdicts.ts, #8006)
export type GuardedReplicationPlan = BackupReplicationPlan & { readonly kept?: true };

const REPLICATION_RECORD_KEYS = [
  'AutomaticBackupReplicationRegion',
  'AutomaticBackupReplicationKmsKeyId',
  'AutomaticBackupReplicationRetentionPeriod',
] as const;

/** Record the previous replication keys, which the instance still runs, or the next deploy drifts. */
export function withKeptBackupReplication(
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): Record<string, unknown> {
  const recorded: Record<string, unknown> = { ...properties };
  for (const key of REPLICATION_RECORD_KEYS) {
    if (key in previousProperties) recorded[key] = previousProperties[key];
    else delete recorded[key];
  }
  return recorded;
}

// RDS refuses a keyless start on an encrypted instance after the stop has run, so refuse before
// any change; a rollback replay keeps the live replication.
export async function guardKeylessReplicationRestart(
  this: RDSProvider,
  plan: BackupReplicationPlan,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  context: UpdateContext | undefined
): Promise<GuardedReplicationPlan> {
  const start = plan.start;
  if (start === undefined || start.kmsKeyId !== undefined) return plan;
  if (context?.desiredFromAwsReadback === true) return plan;
  let instance: Awaited<ReturnType<RDSProvider['describeDBInstance']>>;
  try {
    instance = await this.describeDBInstance(physicalId);
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update DBInstance ${logicalId}: could not read whether it is storage-encrypted before changing its automated backup replication; nothing was changed: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
  if (instance?.StorageEncrypted !== true) return plan;
  if (!plan.stop && liveBackupReplicationRegions(instance).length === 0) return plan;
  if (context?.replayingState === true) {
    this.logger.warn(
      safeMsg`${logicalId}: the rollback leaves the automated backup replication as it is: restarting it to ${start.region} needs a KMS key for this storage-encrypted instance, and the restored properties declare no AutomaticBackupReplicationKmsKeyId`
    );
    return { stop: false, start: undefined, kept: true };
  }
  // cfn-verdict: rds-backup-replication-restart-no-kms (dated in scripts/cfn-verdicts.ts, #8006)
  throw markNonRetryable(
    new ProvisioningError(
      `${resourceType} ${logicalId}: this update restarts the automated backup replication to ${start.region} without an AutomaticBackupReplicationKmsKeyId, ` +
        'and RDS refuses that for a storage-encrypted instance once the old replication is stopped, which would leave it replicating nowhere ' +
        '(CloudFormation fails the same template). Nothing was changed. Declare AutomaticBackupReplicationKmsKeyId (a key in that region), ' +
        'or remove AutomaticBackupReplicationRegion to stop the replication.',
      resourceType,
      logicalId,
      physicalId
    )
  );
}
