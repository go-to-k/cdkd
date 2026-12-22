import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';

/** Fixed names that verify.sh reads and sweeps by; keep them in sync. */
export const ORACLE_INSTANCE_ID = 'cdkd-rds-charset-integ';
export const SQLSERVER_INSTANCE_ID = 'cdkd-rds-timezone-integ';

/**
 * Charset and time zone values are deliberately non-default. L1 on purpose: an SDK-unwired L2
 * default routes to Cloud Control.
 * covers: AWS::RDS::DBInstance
 */
export class RdsDbInstanceCharsetTimezoneStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const timezone =
      process.env.CDKD_TEST_TIMEZONE === 'changed' ? 'UTC' : 'Tokyo Standard Time';

    const vpc = new ec2.Vpc(this, 'CharsetVpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });
    const securityGroup = new ec2.SecurityGroup(this, 'InstanceSecurityGroup', {
      vpc,
      description: 'Security group for the RDS DBInstance charset and time zone integ',
      allowAllOutbound: true,
    });
    const subnetGroup = new rds.SubnetGroup(this, 'CharsetSubnetGroup', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      description: 'Subnet group for the charset and time zone integ DBInstances',
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const common = {
      licenseModel: 'license-included',
      allocatedStorage: '20',
      masterUsername: 'cdkdadmin',
      manageMasterUserPassword: true,
      dbSubnetGroupName: subnetGroup.subnetGroupName,
      vpcSecurityGroups: [securityGroup.securityGroupId],
      publiclyAccessible: false,
      backupRetentionPeriod: 0,
    };

    const oracle = new rds.CfnDBInstance(this, 'OracleInstance', {
      ...common,
      dbInstanceIdentifier: ORACLE_INSTANCE_ID,
      dbInstanceClass: 'db.t3.small',
      engine: 'oracle-se2',
      characterSetName: 'WE8ISO8859P1',
      ncharCharacterSetName: 'UTF8',
    });
    const sqlServer = new rds.CfnDBInstance(this, 'SqlServerInstance', {
      ...common,
      dbInstanceIdentifier: SQLSERVER_INSTANCE_ID,
      dbInstanceClass: 'db.t3.micro',
      engine: 'sqlserver-ex',
      timezone,
    });
    // An L1 with no DeletionPolicy defaults to Snapshot, which would leave a final snapshot every
    // run.
    oracle.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    sqlServer.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
