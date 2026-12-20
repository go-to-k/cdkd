import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as rds from 'aws-cdk-lib/aws-rds';

/**
 * go-to-k/cdkd#8709 (sibling): removing `AvailabilityZones` from an
 * `AWS::RDS::DBCluster` replaces the cluster under CloudFormation (new
 * physical id), while Cloud Control refuses the in-place update ("Resource is
 * immutable"); the registry schema does not list it create-only, so cdkd
 * planned it in place and the deploy failed.
 *
 * covers: AWS::RDS::DBCluster
 *
 * An Aurora PostgreSQL Serverless v2 cluster with no instances (created in
 * about a minute), no `DBClusterIdentifier` (a named cluster's replacement is
 * refused by name, as CloudFormation fails it), and `DeleteAutomatedBackups`,
 * which the SDK provider leaves to Cloud Control, so the record is on the
 * Cloud Control route (verify.sh asserts it). `DeletionPolicy` / `UpdateReplacePolicy: Delete`, so neither the
 * replacement nor the destroy takes a snapshot.
 *
 * `CDKD_TEST_UPDATE=no-azs` removes `AvailabilityZones`.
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
