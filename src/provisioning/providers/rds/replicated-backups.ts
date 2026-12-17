import type { DBInstance } from '@aws-sdk/client-rds';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';

/**
 * go-to-k/cdkd#8546: an instance with automated backup replication
 * (`AutomaticBackupReplicationRegion`, or one started outside the template)
 * leaves its replicated automated backups in the other region when it is
 * deleted. Measured (us-east-1 -> us-east-2, `DeleteDBInstance` with
 * `SkipFinalSnapshot` and `DeleteAutomatedBackups` unset, as cdkd sends it):
 * the source region's automated backups went with the instance, and the
 * replicated one turned `retained` and stayed, billing for its storage.
 *
 * Read from the instance BEFORE the delete (the describe the delete makes
 * anyway, or one only for a record that declares a replication region), and
 * named once the delete succeeded.
 */
export interface ReplicatedBackup {
  region: string;
  /**
   * The replicated backup's ARN: RDS deletes a replicated backup only by ARN
   * (measured: `--dbi-resource-id` in its region answers
   * `DBInstanceAutomatedBackupNotFound`).
   */
  arn: string;
}

/** The replicated automated backups a described instance lists. */
export function replicatedBackupsOf(instance: DBInstance | undefined): ReplicatedBackup[] {
  const out: ReplicatedBackup[] = [];
  for (const r of instance?.DBInstanceAutomatedBackupsReplications ?? []) {
    const arn = r.DBInstanceAutomatedBackupsArn;
    // arn:<partition>:rds:<region>:<account>:auto-backup:<id>
    const parts = arn?.split(':') ?? [];
    if (arn !== undefined && parts[2] === 'rds' && parts[5] === 'auto-backup' && parts[3]) {
      out.push({ region: parts[3], arn });
    }
  }
  return out;
}

/** Whether the record declares a backup replication, so the read is worth a describe. */
export function declaresBackupReplication(
  properties: Record<string, unknown> | undefined
): boolean {
  const region = properties?.['AutomaticBackupReplicationRegion'];
  return typeof region === 'string' && region !== '';
}

/** The warning, once the instance is deleted; `undefined` when nothing is left. */
export function replicatedBackupsWarning(
  logicalId: string,
  backups: readonly ReplicatedBackup[],
  mask?: (text: string) => string
): string | undefined {
  if (backups.length === 0) return undefined;
  const cmd = pasteableAwsCommand(mask);
  const lines = backups.map(
    (b) =>
      safeMsg`  - the replicated automated backups in ${b.region}:` +
      safeMsg`\n      ${cmd`aws rds delete-db-instance-automated-backup --db-instance-automated-backups-arn ${b.arn} --region ${b.region}`.render()}`
  );
  return (
    safeMsg`Deleted ${logicalId} (AWS::RDS::DBInstance), but RDS keeps the automated backups it ` +
    safeMsg`replicated to another region (retained, not deleted with the instance), and they keep ` +
    safeMsg`billing for their storage; cdkd does not delete them. Delete them yourself if you do ` +
    safeMsg`not need to restore from them:\n${asIsMessage(lines.join('\n'))}`
  );
}
