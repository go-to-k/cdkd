import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as backup from 'aws-cdk-lib/aws-backup';

/**
 * Integ probe for the AWS::Backup::* Fn::GetAtt enrichment gap (issue #984).
 *
 * `AWS::Backup::*` types have NO SDK provider (pure Cloud Control). The CC
 * CREATE ResourceModel is sparse for Backup, so `Fn::GetAtt(<Vault>,
 * 'BackupVaultArn')` (the canonical CDK shape, emitted by
 * `vault.backupVaultArn`) fell through cdkd's intrinsic resolver's
 * `constructAttribute` default to the physicalId — which for a BackupVault is
 * the vault NAME, not the ARN. The `CfnOutput('VaultArn')` then carried the
 * bare vault name instead of a real `arn:aws:backup:...` ARN (deploy stayed
 * green — a silent GetAtt divergence).
 *
 * This fixture wires the whole Backup family (Vault + Plan referencing the
 * vault + a tag-based Selection) so the deploy exercises the enrichment, and
 * exposes the vault ARN as a stack output verify.sh asserts starts with
 * `arn:aws:backup:` (NOT the bare vault name).
 */
// covers: AWS::Backup::BackupVault
// covers: AWS::Backup::BackupPlan
// covers: AWS::Backup::BackupSelection
export class BackupStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Phase 1b (issue #2553) renames the vault to prove the stateful guard
    // refuses a plain `cdkd deploy` that would DELETE + CREATE it.
    // `BackupVaultName` is createOnly in the type's registry schema, and
    // `AWS::Backup::*` has NO SDK provider, so the rename is exactly the
    // property-driven replacement through Cloud Control's DELETE that the
    // tier-2 sweep added `AWS::Backup::BackupVault` to `STATEFUL_TYPES` for.
    // The suffix must DIFFER from the default, or the arm is vacuous.
    // The renamed vault carries verify.sh's run id (#8485): Phase 1f locks it
    // in compliance mode, so a killed run's vault must never collide with the
    // next run's.
    const runId = process.env['CDKD_TEST_VAULT_RUN'];
    const renamed = runId === undefined ? 'vault-v2' : `vault-v2-${runId}`;
    const vaultSuffix = process.env['CDKD_TEST_RENAME_VAULT'] === 'true' ? renamed : 'vault';

    const vault = new backup.BackupVault(this, 'Vault', {
      backupVaultName: `${this.stackName.toLowerCase()}-${vaultSuffix}`,
      // No recovery points are ever created in this integ, so the vault is
      // empty and can be deleted cleanly on destroy.
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // go-to-k/cdkd#8081 (Phases 1d/1e): a governance-mode vault lock (no
    // ChangeableForDays, so it never turns into compliance mode and the empty
    // vault still deletes). `LockConfiguration` holds a write-only member, so
    // the Cloud Control update strips the whole key: its removal sends nothing
    // and AWS keeps the lock, where CloudFormation's handler removes it. cdkd
    // must refuse that removal before any AWS call.
    if (process.env['CDKD_TEST_VAULT_LOCK'] === 'true') {
      (vault.node.defaultChild as backup.CfnBackupVault).addPropertyOverride('LockConfiguration', {
        MinRetentionDays: 1,
      });
    }
    // go-to-k/cdkd#8485 (Phases 1f/1g): a compliance-mode lock still in its
    // grace window (`ChangeableForDays`, write-only, minimum 3; verify.sh removes
    // the lock out of band before the destroy, which the grace window allows),
    // then a tags-only redeploy. Re-sending the unchanged `LockConfiguration`
    // made the handler call PutBackupVaultLockConfiguration, restarting the
    // grace window (LockDate moved); CloudFormation sends nothing.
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

    // A tag-based selection exercises AWS::Backup::BackupSelection (its CC
    // primaryIdentifier is the compound `Id` = `<SelectionId>_<BackupPlanId>`,
    // joined by an UNDERSCORE).
    const selection = plan.addSelection('Selection', {
      resources: [
        backup.BackupResource.fromTag('cdkd-backup-integ', 'true'),
      ],
    });

    // The output value is Fn::GetAtt(Vault, 'BackupVaultArn') — the attribute
    // whose enrichment this integ regression-guards.
    new cdk.CfnOutput(this, 'VaultArn', {
      value: vault.backupVaultArn,
    });

    // `Ref` on the selection: CFn returns the bare BackupSelectionId (issue
    // #995). cdkd must return the same, NOT the compound `Id`. Reach the L1
    // child to emit a raw `{Ref: <logicalId>}`.
    const cfnSelection = selection.node.defaultChild as backup.CfnBackupSelection;
    new cdk.CfnOutput(this, 'SelectionRef', {
      value: cfnSelection.ref,
    });
  }
}
