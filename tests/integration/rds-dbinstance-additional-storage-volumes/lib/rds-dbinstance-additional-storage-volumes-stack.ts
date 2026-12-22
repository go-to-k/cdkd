import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';

/** Fixed name that verify.sh reads and sweeps by; keep them in sync. */
export const INSTANCE_ID = 'cdkd-rds-volumes-integ';

type Volume = rds.CfnDBInstance.AdditionalStorageVolumeProperty;

const gp3 = (volumeName: string, allocatedStorage: string): Volume => ({
  volumeName,
  storageType: 'gp3',
  allocatedStorage,
});

const VOLUMES: Record<string, Volume[] | undefined> = {
  initial: [gp3('rdsdbdata2', '20'), gp3('rdsdbdata3', '20')],
  grown: [gp3('rdsdbdata2', '25'), gp3('rdsdbdata3', '20'), gp3('rdsdbdata4', '20')],
  removed: [gp3('rdsdbdata2', '25'), gp3('rdsdbdata4', '20')],
  none: undefined,
};

/**
 * SQL Server SE on db.m6i.large is the smallest that takes extra volumes. L1 on purpose: an
 * SDK-unwired L2 default routes to Cloud Control.
 * covers: AWS::RDS::DBInstance
 */
export class RdsDbInstanceAdditionalStorageVolumesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_VOLUMES ?? 'initial';
    if (!(phase in VOLUMES)) {
      throw new Error(`CDKD_TEST_VOLUMES must be one of ${Object.keys(VOLUMES).join(', ')}`);
    }
    const volumes = VOLUMES[phase];

    const vpc = new ec2.Vpc(this, 'VolumesVpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });
    const securityGroup = new ec2.SecurityGroup(this, 'InstanceSecurityGroup', {
      vpc,
      description: 'Security group for the RDS DBInstance additional storage volumes integ',
      allowAllOutbound: true,
    });
    const subnetGroup = new rds.SubnetGroup(this, 'VolumesSubnetGroup', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      description: 'Subnet group for the additional storage volumes integ DBInstance',
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const instance = new rds.CfnDBInstance(this, 'SqlServerInstance', {
      dbInstanceIdentifier: INSTANCE_ID,
      dbInstanceClass: 'db.m6i.large',
      engine: 'sqlserver-se',
      licenseModel: 'license-included',
      storageType: 'gp3',
      allocatedStorage: '20',
      masterUsername: 'cdkdadmin',
      manageMasterUserPassword: true,
      dbSubnetGroupName: subnetGroup.subnetGroupName,
      vpcSecurityGroups: [securityGroup.securityGroupId],
      publiclyAccessible: false,
      backupRetentionPeriod: 0,
      ...(volumes !== undefined && { additionalStorageVolumes: volumes }),
    });
    // An L1 with no DeletionPolicy defaults to Snapshot, which would leave a final snapshot every
    // run.
    instance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
