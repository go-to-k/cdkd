import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';

/** verify.sh hardcodes this name to read and sweep the instance. */
export const INSTANCE_ID = 'cdkd-rds-procfeat-integ';

/**
 * SQL Server Web needs >= 4 vCPUs; on db.m7i.4xlarge coreCount 4 is non-default. L1 so no L2
 * default routes it to Cloud Control.
 * covers: AWS::RDS::DBInstance
 */
export class RdsDbInstanceProcessorFeaturesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PROCESSOR ?? '';

    const vpc = new ec2.Vpc(this, 'ProcessorVpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });
    const securityGroup = new ec2.SecurityGroup(this, 'InstanceSecurityGroup', {
      vpc,
      description: 'Security group for the RDS DBInstance processor features integ',
      allowAllOutbound: true,
    });
    const subnetGroup = new rds.SubnetGroup(this, 'ProcessorSubnetGroup', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      description: 'Subnet group for the processor features integ DBInstance',
    });
    subnetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const customFeatures = [
      { name: 'coreCount', value: '4' },
      { name: 'threadsPerCore', value: '1' },
    ];

    const instance = new rds.CfnDBInstance(this, 'ProcessorInstance', {
      dbInstanceIdentifier: INSTANCE_ID,
      dbInstanceClass: 'db.m7i.4xlarge',
      engine: 'sqlserver-web',
      licenseModel: 'license-included',
      allocatedStorage: '20',
      masterUsername: 'cdkdadmin',
      manageMasterUserPassword: true,
      dbSubnetGroupName: subnetGroup.subnetGroupName,
      vpcSecurityGroups: [securityGroup.securityGroupId],
      publiclyAccessible: false,
      backupRetentionPeriod: 0,
      copyTagsToSnapshot: phase !== '',
      ...(phase === '' && { processorFeatures: customFeatures }),
      ...(phase === 'use-default' && { useDefaultProcessorFeatures: true }),
      ...(phase === 'reapply' && {
        processorFeatures: customFeatures,
        useDefaultProcessorFeatures: false,
      }),
    });
    // An L1 without a DeletionPolicy defaults to Snapshot, leaving a final snapshot every run.
    instance.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
