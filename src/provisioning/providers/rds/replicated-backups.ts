import type { DBInstance } from '@aws-sdk/client-rds';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';

/**
 * Replicated automated backups outlive DeleteDBInstance and keep billing; read them before the
 * delete.
 */
export interface ReplicatedBackup {
  region: string;
  /** RDS deletes a replicated backup only by ARN. */
  arn: string;
}

export function replicatedBackupsOf(instance: DBInstance | undefined): ReplicatedBackup[] {
  const out: ReplicatedBackup[] = [];
  for (const r of instance?.DBInstanceAutomatedBackupsReplications ?? []) {
    const arn = r.DBInstanceAutomatedBackupsArn;
    const parts = arn?.split(':') ?? [];
    if (arn !== undefined && parts[2] === 'rds' && parts[5] === 'auto-backup' && parts[3]) {
      out.push({ region: parts[3], arn });
    }
  }
  return out;
}

export function declaresBackupReplication(
  properties: Record<string, unknown> | undefined
): boolean {
  const region = properties?.['AutomaticBackupReplicationRegion'];
  return typeof region === 'string' && region !== '';
}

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
