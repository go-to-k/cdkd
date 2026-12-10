import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { UpdateContext } from '../../../types/resource.js';
import type { RDSProvider } from '../rds-provider.js';
import { liveBackupReplicationRegions, type BackupReplicationPlan } from './instance-members.js';

// cfn-verdict: rds-backup-replication-restart-no-kms (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * go-to-k/cdkd#7538: an update that stops an instance's automated backup
 * replication and starts it again without a KMS key, on a storage-encrypted
 * instance, would leave it replicating nowhere: RDS refuses the restart
 * (`Encrypted instances require a valid KMS key ID`) once the stop has
 * already run. CloudFormation fails the same update (measured: a template
 * removing only `AutomaticBackupReplicationKmsKeyId` fails and rolls back
 * with the replication unchanged), so the template path refuses it here,
 * before any call. A rollback replay cannot edit its record, so it keeps the
 * live replication as it is, warns, and records the kept replication
 * ({@link withKeptBackupReplication}).
 *
 * The same holds for a first keyless start while the instance already lists
 * a replication (one started outside the template): `applyBackupReplication`
 * stops every listed one before its start.
 *
 * Whether the instance is encrypted, and what it lists, is read live
 * (`DescribeDBInstances`), only for a plan starting without a key: a snapshot
 * restore or a read replica is encrypted whatever the template says. A read
 * that fails (a missing instance included: the read names it, so RDS answers
 * `DBInstanceNotFound`) fails the update before any change, and a retry may
 * read it.
 *
 * A `cdkd drift --revert` is left to `applyBackupReplication`, which refuses
 * any keyless restart of an encrypted instance before its stop.
 */
/** A plan, `kept` when a rollback replay left the live replication as it is. */
export type GuardedReplicationPlan = BackupReplicationPlan & { readonly kept?: true };

const REPLICATION_RECORD_KEYS = [
  'AutomaticBackupReplicationRegion',
  'AutomaticBackupReplicationKmsKeyId',
  'AutomaticBackupReplicationRetentionPeriod',
] as const;

/**
 * The record of a replay that kept the live replication: the replication
 * keys as the previous (forward) record declared them, which is what the
 * instance still runs; a key that record lacks is dropped. Without it the
 * restored bag would become the next deploy's previous side and drift.
 */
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
