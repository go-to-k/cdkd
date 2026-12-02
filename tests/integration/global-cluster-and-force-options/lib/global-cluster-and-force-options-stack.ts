import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sm from 'aws-cdk-lib/aws-secretsmanager';
import * as wsi from 'aws-cdk-lib/aws-workspacesinstances';

/**
 * Integ probe for write-only delete options Cloud Control `DeleteResource`
 * drops (go-to-k/cdkd#7547).
 *
 * covers: AWS::Bedrock::AutomatedReasoningPolicy
 * covers: AWS::RDS::GlobalCluster
 * covers: AWS::RDS::DBCluster
 * covers: AWS::RDS::DBInstance
 * covers: AWS::SecretsManager::Secret
 * covers: AWS::WorkspacesInstances::WorkspaceInstance
 * covers: AWS::WorkspacesInstances::Volume
 * covers: AWS::WorkspacesInstances::VolumeAssociation
 *
 * - `Policy` (`ForceDelete: true`): verify.sh publishes a version and a
 *   guardrail referencing it; Bedrock refuses a plain delete of a policy with
 *   versions.
 * - `Cluster` (Aurora Serverless v2, member of `Global`, `DeletionPolicy:
 *   Delete`, `DeleteAutomatedBackups: false`): verify.sh seeds its record's
 *   `GlobalClusterIdentifier` to an unresolved intrinsic, the shape an import
 *   records, which used to stay on Cloud Control and lose the backups.
 * - `Assoc` (`DisassociateMode: FORCE`): verify.sh reads the disassociate call
 *   CloudTrail recorded.
 */
export class GlobalClusterAndForceOptionsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const prefix = 'cdkd-gcfo';

    new bedrock.CfnAutomatedReasoningPolicy(this, 'Policy', {
      name: `${prefix}-policy`,
      forceDelete: true,
      policyDefinition: {
        version: '1.0',
        types: [],
        variables: [{ name: 'age', type: 'INT', description: 'The age of the applicant in years' }],
        rules: [{ id: 'A1B2C3D4E5F6', expression: '(>= age 18)' }],
      },
    });

    // The master password is a generated secret read by dynamic reference.
    const password = new sm.CfnSecret(this, 'Password', {
      generateSecretString: { passwordLength: 24, excludePunctuation: true },
    });
    const global = new rds.CfnGlobalCluster(this, 'Global', {
      globalClusterIdentifier: `${prefix}-global`,
      engine: 'aurora-mysql',
      engineVersion: '8.0.mysql_aurora.3.08.2',
      deletionProtection: false,
    });
    const cluster = new rds.CfnDBCluster(this, 'Cluster', {
      dbClusterIdentifier: `${prefix}-cluster`,
      engine: 'aurora-mysql',
      engineVersion: '8.0.mysql_aurora.3.08.2',
      globalClusterIdentifier: global.ref,
      masterUsername: 'admin',
      masterUserPassword: `{{resolve:secretsmanager:${password.ref}}}`,
      backupRetentionPeriod: 1,
      deleteAutomatedBackups: false,
      serverlessV2ScalingConfiguration: { minCapacity: 0.5, maxCapacity: 1 },
    });
    cluster.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    const writer = new rds.CfnDBInstance(this, 'Writer', {
      dbClusterIdentifier: cluster.ref,
      dbInstanceClass: 'db.serverless',
      engine: 'aurora-mysql',
    });
    writer.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;

    const vpc = ec2.Vpc.fromLookup(this, 'DefaultVpc', { isDefault: true });
    const subnet = vpc.publicSubnets[0]!;
    const instance = new wsi.CfnWorkspaceInstance(this, 'Instance', {
      managedInstance: {
        imageId: '{{resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64}}',
        instanceType: 't3.micro',
        subnetId: subnet.subnetId,
      },
    });
    const volume = new wsi.CfnVolume(this, 'Volume', {
      availabilityZone: subnet.availabilityZone,
      sizeInGb: 1,
    });
    new wsi.CfnVolumeAssociation(this, 'Assoc', {
      workspaceInstanceId: instance.attrWorkspaceInstanceId,
      volumeId: volume.attrVolumeId,
      device: '/dev/sdf',
      disassociateMode: 'FORCE',
    });
  }
}
