import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as rds from 'aws-cdk-lib/aws-rds';

/**
 * DeleteAutomatedBackups keeps this on the Cloud Control route. No DBClusterIdentifier: a named
 * replacement is refused.
 * covers: AWS::RDS::DBCluster
 */
export class RdsClusterAzRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    cdk.Tags.of(this).add('cdkd-integ-fixture', 'rds-cluster-az-removal');
    const region = process.env.CDK_DEFAULT_REGION ?? 'us-east-1';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      availabilityZones: [`${region}a`, `${region}b`],
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });
    const sg = new ec2.SecurityGroup(this, 'Sg', {
      vpc,
      description: 'cdkd integ rds-cluster-az-removal',
      allowAllOutbound: true,
    });
    const subnetGroup = new rds.CfnDBSubnetGroup(this, 'SubnetGroup', {
      dbSubnetGroupDescription: 'cdkd integ rds-cluster-az-removal',
      subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
    });
    const key = new kms.Key(this, 'Key', {
      description: 'cdkd integ rds-cluster-az-removal',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const cluster = new rds.CfnDBCluster(this, 'Cluster', {
      engine: 'aurora-postgresql',
      engineVersion: '17.5',
      masterUsername: 'dbadmin',
      manageMasterUserPassword: true,
      masterUserSecret: { kmsKeyId: key.keyId },
      dbSubnetGroupName: subnetGroup.ref,
      vpcSecurityGroupIds: [sg.securityGroupId],
      storageEncrypted: true,
      deleteAutomatedBackups: true,
      serverlessV2ScalingConfiguration: { minCapacity: 0.5, maxCapacity: 2 },
      ...(process.env.CDKD_TEST_UPDATE === 'no-azs'
        ? {}
        : { availabilityZones: [`${region}a`, `${region}b`] }),
    });
    cluster.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    cluster.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.DELETE;
  }
}
