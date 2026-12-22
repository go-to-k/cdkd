import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import type { Construct } from 'constructs';

export class RdsDbInstanceSnapshotRestoreStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const snapshotId = process.env.CDKD_TEST_SNAPSHOT_ID;
    const clusterSnapshotId = process.env.CDKD_TEST_CLUSTER_SNAPSHOT_ID;
    const pointInTime = process.env.CDKD_TEST_PITR === 'true';
    const restoreTime = process.env.CDKD_TEST_PITR_RESTORE_TIME;
    const clusterReplica = process.env.CDKD_TEST_CLUSTER_REPLICA === 'true';
    const ccRoute = process.env.CDKD_TEST_CC === 'true';
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const fail = process.env.CDKD_TEST_FAIL === 'true';

    cdk.Tags.of(this).add('cdkd-integ-fixture', 'rds-dbinstance-snapshot-restore');

    // Three AZs: a Multi-AZ DB cluster needs them.
    const region = process.env.CDK_DEFAULT_REGION ?? process.env.AWS_REGION ?? 'us-east-1';
    const vpc = new ec2.Vpc(this, 'Vpc', {
      availabilityZones: [`${region}a`, `${region}b`, `${region}c`],
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });

    const subnetGroup = new rds.CfnDBSubnetGroup(this, 'SubnetGroup', {
      dbSubnetGroupName: 'cdkd-integ-rds-inst-snap-5640',
      dbSubnetGroupDescription: 'cdkd integ rds instance snapshot restore subnet group',
      subnetIds: vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_ISOLATED }).subnetIds,
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const source = new rds.CfnDBInstance(this, 'Source', {
      dbInstanceIdentifier: 'cdkd-integ-rds-inst-src-5640',
      engine: 'postgres',
      dbInstanceClass: 'db.t3.micro',
      allocatedStorage: '20',
      storageType: 'gp2',
      dbName: 'appdb',
      masterUsername: 'cdkdadmin',
      manageMasterUserPassword: true,
      dbSubnetGroupName: subnetGroup.ref,
      backupRetentionPeriod: 1,
      // Set so the maintenance window never overlaps the backup window.
      preferredBackupWindow: '04:00-04:30',
      preferredMaintenanceWindow: 'sun:10:00-sun:10:30',
      publiclyAccessible: false,
      deletionProtection: false,
    });
    source.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const sourceCluster = new rds.CfnDBCluster(this, 'SourceCluster', {
      dbClusterIdentifier: 'cdkd-integ-rds-maz-src-5640',
      engine: 'postgres',
      masterUsername: 'postgres',
      manageMasterUserPassword: true,
      dbSubnetGroupName: subnetGroup.ref,
      dbClusterInstanceClass: 'db.c6gd.medium',
      storageType: 'io1',
      allocatedStorage: 100,
      iops: 1000,
      backupRetentionPeriod: 1,
      deletionProtection: false,
    });
    sourceCluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (snapshotId !== undefined && snapshotId !== '') {
      const restored = new rds.CfnDBInstance(this, 'SnapInstance', {
        dbInstanceIdentifier: 'cdkd-integ-rds-inst-restored-5640',
        dbSnapshotIdentifier: snapshotId,
        dbInstanceClass: 'db.t3.micro',
        // Deliberately not the snapshot's user: a restore keeps the snapshot's, and cdkd warns.
        masterUsername: 'otheradmin',
        dbSubnetGroupName: subnetGroup.ref,
        port: '5434',
        copyTagsToSnapshot: true,
        backupRetentionPeriod: isUpdate ? 4 : 3,
        preferredBackupWindow: '05:00-05:30',
        // RDS's random maintenance window could overlap the backup window, which fails the
        // follow-up ModifyDBInstance.
        preferredMaintenanceWindow: 'sun:10:00-sun:10:30',
        publiclyAccessible: false,
        deletionProtection: false,
      });
      restored.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }

    if (clusterSnapshotId !== undefined && clusterSnapshotId !== '') {
      const fromCluster = new rds.CfnDBInstance(this, 'ClusterSnapInstance', {
        dbInstanceIdentifier: 'cdkd-integ-rds-inst-from-maz-5640',
        ...(!removal && { dbClusterSnapshotIdentifier: clusterSnapshotId }),
        ...(ccRoute && { engine: 'postgres' }),
        dbInstanceClass: 'db.t3.micro',
        dbSubnetGroupName: subnetGroup.ref,
        port: '5435',
        backupRetentionPeriod: 2,
        preferredBackupWindow: '06:00-06:30',
        preferredMaintenanceWindow: 'sun:10:00-sun:10:30',
        publiclyAccessible: false,
        deletionProtection: false,
      });
      fromCluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      if (fail) {
        // Deliberately out of range (60..1209600): the create must fail after the instance's
        // update.
        const failing = new cdk.CfnResource(this, 'FailingQueue', {
          type: 'AWS::SQS::Queue',
          properties: { MessageRetentionPeriod: 10 },
        });
        failing.node.addDependency(fromCluster);
      }
    }

    if (pointInTime) {
      const restoredToTime = new rds.CfnDBInstance(this, 'PitrInstance', {
        dbInstanceIdentifier: 'cdkd-integ-rds-inst-pitr-5640',
        // With a point-in-time key this is the restore's source, not a replica's.
        sourceDbInstanceIdentifier: source.ref,
        useLatestRestorableTime: true,
        ...(restoreTime !== undefined && restoreTime !== '' && { restoreTime }),
        dbInstanceClass: 'db.t3.micro',
        dbSubnetGroupName: subnetGroup.ref,
        port: '5436',
        maxAllocatedStorage: 40,
        backupRetentionPeriod: isUpdate ? 3 : 2,
        preferredBackupWindow: '07:00-07:30',
        preferredMaintenanceWindow: 'sun:10:00-sun:10:30',
        publiclyAccessible: false,
        deletionProtection: false,
      });
      restoredToTime.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }

    if (clusterReplica) {
      const replica = new rds.CfnDBInstance(this, 'ClusterReplicaInstance', {
        dbInstanceIdentifier: 'cdkd-integ-rds-inst-maz-rr-5640',
        ...(!isUpdate && { sourceDbClusterIdentifier: sourceCluster.ref }),
        dbInstanceClass: 'db.t3.micro',
        dbSubnetGroupName: subnetGroup.ref,
        // RDS creates the replica with the cluster's allocated storage, so this must match it.
        allocatedStorage: '100',
        storageType: 'gp3',
        preferredMaintenanceWindow: 'sun:11:00-sun:11:30',
        publiclyAccessible: false,
        deletionProtection: false,
      });
      replica.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }
  }
}
