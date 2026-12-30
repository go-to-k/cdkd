import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';

/** Must match CLUSTER_ID in verify.sh, whose cleanup addresses the cluster by it. */
export const CLUSTER_ID = 'cdkd-integ-multiaz-5639';

/** covers: AWS::RDS::DBCluster */
export class RdsMultiAzClusterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // verify.sh cleanup sweeps the VPC by this tag when an interrupted run left no state record.
    cdk.Tags.of(this).add('cdkd-integ-fixture', 'rds-multiaz-cluster');

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = isUpdate && process.env.CDKD_TEST_REMOVAL === 'true';

    // `db.c6gd.*` Multi-AZ DB clusters are not orderable in us-east-1e, so the zones are pinned.
    const region = process.env.CDK_DEFAULT_REGION ?? 'us-east-1';
    const vpc = new ec2.Vpc(this, 'MultiAzVpc', {
      availabilityZones: [`${region}a`, `${region}b`, `${region}c`],
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });

    const securityGroup = new ec2.SecurityGroup(this, 'ClusterSecurityGroup', {
      vpc,
      description: 'Security group for the Multi-AZ DB cluster integ',
      allowAllOutbound: true,
    });

    const subnetGroup = new rds.SubnetGroup(this, 'MultiAzSubnetGroup', {
      vpc,
      subnetGroupName: CLUSTER_ID,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      description: 'Subnet group for the Multi-AZ DB cluster integ',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const cluster = new rds.CfnDBCluster(this, 'MultiAzCluster', {
      dbClusterIdentifier: CLUSTER_ID,
      engine: 'postgres',
      masterUsername: 'postgres',
      manageMasterUserPassword: true,
      dbSubnetGroupName: subnetGroup.subnetGroupName,
      vpcSecurityGroupIds: [securityGroup.securityGroupId],
      storageType: 'io1',
      // RDS takes 35 days at most, so 36 makes it refuse the whole ModifyDBCluster.
      backupRetentionPeriod: process.env.CDKD_TEST_REFUSED === 'true' ? 36 : isRemoval ? 2 : 1,
      ...(!isRemoval && {
        dbClusterInstanceClass: isUpdate ? 'db.c6gd.large' : 'db.c6gd.medium',
        allocatedStorage: isUpdate ? 120 : 100,
        iops: isUpdate ? 1200 : 1000,
      }),
    });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
