import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as neptune from 'aws-cdk-lib/aws-neptune';

/**
 * Both clusters declare a security group, which AWS refuses beside a major upgrade, even an
 * unchanged one. Aurora has the same case in `rds-aurora`. The instances are needed: AWS refuses an EngineVersion on a cluster with no healthy primary.
 * covers: AWS::DocDB::DBCluster, AWS::DocDB::DBInstance, AWS::DocDB::DBSubnetGroup
 * covers: AWS::Neptune::DBCluster, AWS::Neptune::DBInstance, AWS::Neptune::DBSubnetGroup
 */
export class DbClusterMajorUpgradeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const upgraded = process.env['CDKD_TEST_UPGRADED'] === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });

    new docdb.DatabaseCluster(this, 'Cluster', {
      dbClusterName: `${this.stackName.toLowerCase()}-docdb`,
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      masterUser: { username: 'cdkdadmin' },
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MEDIUM),
      instances: 1,
      engineVersion: upgraded ? '5.0.0' : '4.0.0',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const subnetGroup = new neptune.CfnDBSubnetGroup(this, 'NeptuneSubnets', {
      dbSubnetGroupDescription: 'cdkd integ db-cluster-major-upgrade',
      subnetIds: vpc.isolatedSubnets.map((s) => s.subnetId),
    });
    const securityGroup = new ec2.SecurityGroup(this, 'NeptuneGroup', { vpc });
    const graph = new neptune.CfnDBCluster(this, 'Graph', {
      dbClusterIdentifier: `${this.stackName.toLowerCase()}-neptune`,
      dbSubnetGroupName: subnetGroup.ref,
      vpcSecurityGroupIds: [securityGroup.securityGroupId],
      engineVersion: upgraded ? '1.5.0.0' : '1.4.7.0',
      deletionProtection: false,
    });
    graph.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const writer = new neptune.CfnDBInstance(this, 'GraphWriter', {
      dbClusterIdentifier: graph.ref,
      dbInstanceClass: 'db.t4g.medium',
    });
    writer.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
