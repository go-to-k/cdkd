import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';

/**
 * CDKD_TEST_UPDATE: '' declares StaticMembers, `swap` ExcludedMembers instead, `none` neither,
 * `none-renamed` neither under a new identifier.
 * covers: AWS::RDS::DBClusterEndpoint
 */
export class RdsClusterEndpointMemberRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    cdk.Tags.of(this).add('cdkd-integ-fixture', 'rds-cluster-endpoint-member-removal');
    const region = process.env.CDK_DEFAULT_REGION ?? 'us-east-1';
    const phase = process.env.CDKD_TEST_UPDATE ?? '';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      availabilityZones: [`${region}a`, `${region}b`],
      natGateways: 0,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });
    const subnetGroup = new rds.CfnDBSubnetGroup(this, 'SubnetGroup', {
      dbSubnetGroupDescription: 'cdkd integ rds-cluster-endpoint-member-removal',
      subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
    });
    // verify.sh puts HandEditGroup on the cluster by hand, and drift --revert takes it off (#9605).
    const clusterGroup = new ec2.SecurityGroup(this, 'ClusterGroup', { vpc });
    new ec2.SecurityGroup(this, 'HandEditGroup', { vpc });
    const cluster = new rds.CfnDBCluster(this, 'Cluster', {
      engine: 'aurora-postgresql',
      engineVersion: '17.5',
      masterUsername: 'dbadmin',
      manageMasterUserPassword: true,
      dbSubnetGroupName: subnetGroup.ref,
      storageEncrypted: true,
      vpcSecurityGroupIds: [clusterGroup.securityGroupId],
      backupRetentionPeriod: 1,
      serverlessV2ScalingConfiguration: { minCapacity: 0.5, maxCapacity: 1 },
    });
    cluster.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    cluster.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.DELETE;
    const instance = new rds.CfnDBInstance(this, 'Instance', {
      dbClusterIdentifier: cluster.ref,
      dbInstanceClass: 'db.serverless',
      engine: 'aurora-postgresql',
    });
    instance.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
    instance.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.DELETE;

    new rds.CfnDBClusterEndpoint(this, 'Endpoint', {
      dbClusterEndpointIdentifier:
        phase === 'none-renamed' ? 'cdkd-integ-8875-b' : 'cdkd-integ-8875-a',
      dbClusterIdentifier: cluster.ref,
      customEndpointType: 'ANY',
      ...(phase === '' ? { staticMembers: [instance.ref] } : {}),
      ...(phase === 'swap' ? { excludedMembers: [instance.ref] } : {}),
    });
  }
}
