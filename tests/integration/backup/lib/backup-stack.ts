import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as backup from 'aws-cdk-lib/aws-backup';

// covers: AWS::Backup::BackupVault
// covers: AWS::Backup::BackupPlan
// covers: AWS::Backup::BackupSelection
export class BackupStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // The renamed vault carries a per-run id: it gets compliance-locked later, so a killed run's
    // vault must not collide with the next run's.
    const runId = process.env['CDKD_TEST_VAULT_RUN'];
    const renamed = runId === undefined ? 'vault-v2' : `vault-v2-${runId}`;
    const vaultSuffix = process.env['CDKD_TEST_RENAME_VAULT'] === 'true' ? renamed : 'vault';

    const vault = new backup.BackupVault(this, 'Vault', {
      backupVaultName: `${this.stackName.toLowerCase()}-${vaultSuffix}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // No ChangeableForDays: governance mode never hardens into compliance mode, so the empty vault
    // still deletes.
    if (process.env['CDKD_TEST_VAULT_LOCK'] === 'true') {
      (vault.node.defaultChild as backup.CfnBackupVault).addPropertyOverride('LockConfiguration', {
        MinRetentionDays: 1,
      });
    }
    // Compliance-mode lock (ChangeableForDays minimum 3): verify.sh must remove it within the
    // grace window, before destroy.
    if (process.env['CDKD_TEST_VAULT_LOCK'] === 'changeable') {
      (vault.node.defaultChild as backup.CfnBackupVault).addPropertyOverride('LockConfiguration', {
        MinRetentionDays: 1,
        ChangeableForDays: 3,
      });
    }
    const vaultTag = process.env['CDKD_TEST_VAULT_TAG'];
    if (vaultTag !== undefined) cdk.Tags.of(vault).add('cdkd-8485', vaultTag);

    const plan = new backup.BackupPlan(this, 'Plan', {
      backupPlanName: `${this.stackName.toLowerCase()}-plan`,
      backupVault: vault,
      backupPlanRules: [
        new backup.BackupPlanRule({
          ruleName: 'DailyRule',
          scheduleExpression: cdk.aws_events.Schedule.cron({
            hour: '5',
            minute: '0',
          }),
          deleteAfter: cdk.Duration.days(35),
        }),
      ],
    });

    const selection = plan.addSelection('Selection', {
      resources: [
        backup.BackupResource.fromTag('cdkd-backup-integ', 'true'),
      ],
    });

    new cdk.CfnOutput(this, 'VaultArn', {
      value: vault.backupVaultArn,
    });

    const cfnSelection = selection.node.defaultChild as backup.CfnBackupSelection;
    new cdk.CfnOutput(this, 'SelectionRef', {
      value: cfnSelection.ref,
    });
  }
}
