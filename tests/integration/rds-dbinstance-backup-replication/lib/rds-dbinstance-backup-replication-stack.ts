import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';

/** Fixed name that verify.sh reads and sweeps by; keep them in sync. */
export const INSTANCE_ID = 'cdkd-rds-bkrepl-integ';

/**
 * The KMS key is passed in: it must live in the destination region. L1 on purpose: an SDK-unwired
 * L2 default routes to Cloud Control.
 * covers: AWS::RDS::DBInstance
 */
export class RdsDbInstanceBackupReplicationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_BR ?? '';
    const destination = process.env.CDKD_TEST_BR_DEST ?? 'us-west-2';
    // Unset only in a teardown synth outside verify.sh, which deploys nothing.
    const replicaKey = process.env.CDKD_TEST_BR_KMS;

    const vpc = new ec2.Vpc(this, 'BackupReplicationVpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });
    const securityGroup = new ec2.SecurityGroup(this, 'InstanceSecurityGroup', {
      vpc,
      description: 'Security group for the RDS DBInstance backup replication integ',
      allowAllOutbound: true,
    });
    const subnetGroup = new rds.SubnetGroup(this, 'BackupReplicationSubnetGroup', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      description: 'Subnet group for the backup replication integ DBInstance',
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const instance = new rds.CfnDBInstance(this, 'BackupReplicationInstance', {
      dbInstanceIdentifier: INSTANCE_ID,
      dbInstanceClass: 'db.t4g.micro',
      engine: 'postgres',
      allocatedStorage: '20',
      masterUsername: 'cdkdadmin',
      manageMasterUserPassword: true,
      dbSubnetGroupName: subnetGroup.subnetGroupName,
      vpcSecurityGroups: [securityGroup.securityGroupId],
      publiclyAccessible: false,
      storageEncrypted: true,
      // Backup replication needs automated backups on the source.
      backupRetentionPeriod: 1,
      ...(phase !== 'removed' && {
        automaticBackupReplicationRegion: destination,
        automaticBackupReplicationRetentionPeriod: phase === '' ? 2 : 3,
      }),
      ...(phase !== 'removed' &&
        phase !== 'keyless' && { automaticBackupReplicationKmsKeyId: replicaKey }),
    });
    // An L1 with no DeletionPolicy defaults to Snapshot, which would leave a final snapshot every
    // run.
    instance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
