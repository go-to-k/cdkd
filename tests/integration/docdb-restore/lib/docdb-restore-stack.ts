import * as cdk from 'aws-cdk-lib';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

export const SNAPSHOT_ID = 'cdkd-integ-docdb-restore-5628';

export class DocdbRestoreStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const isRestore = process.env.CDKD_TEST_RESTORE === 'true';
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const restoreTime = process.env.CDKD_TEST_RESTORE_TIME;

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ cidrMask: 24, name: 'Public', subnetType: ec2.SubnetType.PUBLIC }],
    });

    const subnetGroup = new docdb.CfnDBSubnetGroup(this, 'SubnetGroup', {
      dbSubnetGroupName: 'cdkd-integ-docdb-restore-5628',
      dbSubnetGroupDescription: 'cdkd integ docdb restore subnet group',
      subnetIds: vpc.selectSubnets({ subnetType: ec2.SubnetType.PUBLIC }).subnetIds,
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // DocDB reserves the MasterUsername `admin`; passwords are 8-100 chars without `/`, `"` or
    // `@`.
    const source = new docdb.CfnDBCluster(this, 'Source', {
      dbClusterIdentifier: 'cdkd-integ-docdb-restore-src-5628',
      engineVersion: '5.0.0',
      masterUsername: 'cdkdadmin',
      masterUserPassword: 'TempPass1234!',
      port: 27018,
      dbSubnetGroupName: subnetGroup.ref,
      backupRetentionPeriod: 1,
      deletionProtection: false,
    });
    source.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (!isRestore) return;

    const params = new docdb.CfnDBClusterParameterGroup(this, 'ClusterParams', {
      name: 'cdkd-integ-docdb-restore-5628',
      family: 'docdb5.0',
      description: 'cdkd integ docdb restore cluster parameter group',
      parameters: { tls: 'enabled' },
    });
    params.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const snap = new docdb.CfnDBCluster(this, 'SnapCluster', {
      dbClusterIdentifier: 'cdkd-integ-docdb-restore-snap-5628',
      snapshotIdentifier: SNAPSHOT_ID,
      engineVersion: '5.0.0',
      // Differs from the source on purpose: a restore keeps the source's user name.
      masterUsername: 'otheradmin',
      masterUserPassword: 'TempPass5678!',
      dbSubnetGroupName: subnetGroup.ref,
      dbClusterParameterGroupName: params.ref,
      backupRetentionPeriod: 3,
      preferredBackupWindow: '05:00-05:30',
      preferredMaintenanceWindow: 'sun:06:00-sun:06:30',
      copyTagsToSnapshot: true,
      deletionProtection: false,
    });
    snap.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    snap.addDependency(source);

    const pitr = new docdb.CfnDBCluster(this, 'PitrCluster', {
      dbClusterIdentifier: 'cdkd-integ-docdb-restore-pitr-5628',
      sourceDbClusterIdentifier: source.ref,
      useLatestRestorableTime: true,
      // copy-on-write needs a source with an instance, so it is only set by an in-place update.
      restoreType: isUpdate ? 'copy-on-write' : 'full-copy',
      masterUsername: 'otheradmin',
      dbSubnetGroupName: subnetGroup.ref,
      backupRetentionPeriod: isUpdate ? 6 : 5,
      preferredBackupWindow: '05:00-05:30',
      preferredMaintenanceWindow: 'sun:06:00-sun:06:30',
      dbClusterParameterGroupName: params.ref,
      deletionProtection: false,
    });
    pitr.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    if (restoreTime === undefined || restoreTime === '') return;
    const timed = new docdb.CfnDBCluster(this, 'TimeCluster', {
      dbClusterIdentifier: 'cdkd-integ-docdb-restore-time-5628',
      sourceDbClusterIdentifier: source.ref,
      restoreToTime: restoreTime,
      restoreType: 'full-copy',
      masterUsername: 'otheradmin',
      dbSubnetGroupName: subnetGroup.ref,
      backupRetentionPeriod: 4,
      dbClusterParameterGroupName: params.ref,
      deletionProtection: false,
    });
    timed.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
