import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import type { Construct } from 'constructs';

export class RdsPitrRestoreStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const isRestore = process.env.CDKD_TEST_RESTORE === 'true';
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const restoreTime = process.env.CDKD_TEST_RESTORE_TIME;
    const snapshotId = process.env.CDKD_TEST_SNAPSHOT_ID;

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    const subnetGroup = new rds.CfnDBSubnetGroup(this, 'SubnetGroup', {
      dbSubnetGroupName: 'cdkd-integ-rds-pitr-5639',
      dbSubnetGroupDescription: 'cdkd integ rds pitr restore subnet group',
      subnetIds: vpc.selectSubnets({ subnetType: ec2.SubnetType.PUBLIC }).subnetIds,
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const source = new rds.CfnDBCluster(this, 'Source', {
      dbClusterIdentifier: 'cdkd-integ-rds-pitr-src-5639',
      engine: 'aurora-postgresql',
      engineVersion: '17.9',
      masterUsername: 'cdkdadmin',
      masterUserPassword: 'TempPass1234',
      dbSubnetGroupName: subnetGroup.ref,
      backupRetentionPeriod: 3,
      serverlessV2ScalingConfiguration: { minCapacity: 0.5, maxCapacity: 1 },
      deletionProtection: false,
    });
    source.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (!isRestore) return;

    const params = new rds.CfnDBClusterParameterGroup(this, 'ClusterParams', {
      dbClusterParameterGroupName: 'cdkd-integ-rds-pitr-5639',
      family: 'aurora-postgresql17',
      description: 'cdkd integ rds pitr restore cluster parameter group',
      parameters: { log_min_duration_statement: '1000' },
    });
    params.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const pitr = new rds.CfnDBCluster(this, 'PitrCluster', {
      dbClusterIdentifier: 'cdkd-integ-rds-pitr-latest-5639',
      engine: 'aurora-postgresql',
      sourceDbClusterIdentifier: source.ref,
      useLatestRestorableTime: true,
      restoreType: 'full-copy',
      // Deliberately differs from the source: a restore keeps the source's user name, and cdkd
      // warns.
      masterUsername: 'otheradmin',
      dbSubnetGroupName: subnetGroup.ref,
      port: 5434,
      copyTagsToSnapshot: true,
      serverlessV2ScalingConfiguration: { minCapacity: 0.5, maxCapacity: 1 },
      dbClusterParameterGroupName: params.ref,
      backupRetentionPeriod: isUpdate ? 6 : 5,
      preferredBackupWindow: '05:00-05:30',
      // Declared so RDS's random maintenance window cannot overlap the backup window, which fails
      // the follow-up ModifyDBCluster.
      preferredMaintenanceWindow: 'sun:10:00-sun:10:30',
      enableHttpEndpoint: true,
      deletionProtection: false,
    });
    pitr.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const byId = new rds.CfnDBCluster(this, 'IdCluster', {
      dbClusterIdentifier: 'cdkd-integ-rds-pitr-id-5639',
      engine: 'aurora-postgresql',
      sourceDbClusterResourceId: source.attrDbClusterResourceId,
      useLatestRestorableTime: true,
      masterUsername: 'otheradmin',
      dbSubnetGroupName: subnetGroup.ref,
      port: 5436,
      serverlessV2ScalingConfiguration: { minCapacity: 0.5, maxCapacity: 1 },
      dbClusterParameterGroupName: params.ref,
      backupRetentionPeriod: 2,
      deletionProtection: false,
    });
    byId.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (snapshotId !== undefined && snapshotId !== '') {
      const snap = new rds.CfnDBCluster(this, 'SnapCluster', {
        dbClusterIdentifier: 'cdkd-integ-rds-pitr-snap-5639',
        engine: 'aurora-postgresql',
        engineVersion: '17.9',
        snapshotIdentifier: snapshotId,
        masterUsername: 'otheradmin',
        dbSubnetGroupName: subnetGroup.ref,
        port: 5435,
        copyTagsToSnapshot: true,
        dbClusterParameterGroupName: params.ref,
        serverlessV2ScalingConfiguration: { minCapacity: 0.5, maxCapacity: 1 },
        backupRetentionPeriod: 4,
        preferredBackupWindow: '06:00-06:30',
        // Keeps RDS's random maintenance window off the backup window, which would fail the
        // ModifyDBCluster.
        preferredMaintenanceWindow: 'sun:10:00-sun:10:30',
        deletionProtection: false,
      });
      snap.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }

    if (restoreTime === undefined || restoreTime === '') return;
    const timed = new rds.CfnDBCluster(this, 'TimeCluster', {
      dbClusterIdentifier: 'cdkd-integ-rds-pitr-time-5639',
      engine: 'aurora-postgresql',
      sourceDbClusterIdentifier: source.ref,
      restoreToTime: restoreTime,
      masterUsername: 'otheradmin',
      dbSubnetGroupName: subnetGroup.ref,
      serverlessV2ScalingConfiguration: { minCapacity: 0.5, maxCapacity: 1 },
      dbClusterParameterGroupName: params.ref,
      deletionProtection: false,
    });
    timed.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
