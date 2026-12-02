import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { UpdateContext } from '../../../types/resource.js';
import type { RDSProvider } from '../rds-provider.js';
import type { BackupReplicationPlan } from './instance-members.js';

/**
 * go-to-k/cdkd#7538: an update that stops an instance's automated backup
 * replication and starts it again without a KMS key, on a storage-encrypted
 * instance, would leave it replicating nowhere: RDS refuses the restart
 * (`Encrypted instances require a valid KMS key ID`) once the stop has
 * already run. CloudFormation fails the same update (measured: a template
 * removing only `AutomaticBackupReplicationKmsKeyId` fails and rolls back
 * with the replication unchanged), so the template path refuses it here,
 * before any call. A rollback replay cannot edit its record, so it keeps the
 * live replication as it is and warns instead.
 *
 * Whether the instance is encrypted is read live (`StorageEncrypted`), only
 * when the plan has that shape: a snapshot restore or a read replica is
 * encrypted whatever the template says. A read that fails or finds no
 * instance leaves the plan as it is, as before this guard.
 *
 * A `cdkd drift --revert` is left to `applyBackupReplication`, which refuses
 * any keyless restart of an encrypted instance before its stop.
 */
export async function guardKeylessReplicationRestart(
  this: RDSProvider,
  plan: BackupReplicationPlan,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  context: UpdateContext | undefined
): Promise<BackupReplicationPlan> {
  const start = plan.start;
  if (!plan.stop || start === undefined || start.kmsKeyId !== undefined) return plan;
  if (context?.desiredFromAwsReadback === true) return plan;
  let encrypted: boolean;
  try {
    encrypted = (await this.describeDBInstance(physicalId))?.StorageEncrypted === true;
  } catch (error) {
    this.logger.debug(
      safeMsg`Could not read whether ${logicalId} is storage-encrypted before restarting its automated backup replication: ${error instanceof Error ? error.message : String(error)}`
    );
    return plan;
  }
  if (!encrypted) return plan;
  if (context?.replayingState === true) {
    this.logger.warn(
      safeMsg`${logicalId}: the rollback leaves the automated backup replication as it is: restarting it to ${start.region} needs a KMS key for this storage-encrypted instance, and the restored properties declare no AutomaticBackupReplicationKmsKeyId`
    );
    return { stop: false, start: undefined };
  }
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
