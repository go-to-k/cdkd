import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as docdb from 'aws-cdk-lib/aws-docdb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as neptune from 'aws-cdk-lib/aws-neptune';
import * as sqs from 'aws-cdk-lib/aws-sqs';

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

    // The deploy fails after both upgrades: they stay, and everything else is rolled back.
    const failing = process.env['CDKD_TEST_FAIL'] === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [
        { cidrMask: 24, name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      ],
    });

    // One parameter group per engine family: AWS refuses the old one on an upgraded cluster.
    const documents = ['docdb4.0', 'docdb5.0'].map(
      (family, i) =>
        new docdb.ClusterParameterGroup(this, `DocumentsParams${i}`, {
          family,
          parameters: { ttl_monitor: 'enabled' },
        })
    );
    const graphs = ['neptune1.4', 'neptune1.5'].map(
      (family, i) =>
        new neptune.CfnDBClusterParameterGroup(this, `GraphParams${i}`, {
          family,
          description: 'cdkd integ db-cluster-major-upgrade',
          parameters: { neptune_query_timeout: '120000' },
        })
    );
    const current = upgraded ? 1 : 0;

    const documentCluster = new docdb.DatabaseCluster(this, 'Cluster', {
      dbClusterName: `${this.stackName.toLowerCase()}-docdb`,
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      masterUser: { username: 'cdkdadmin' },
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MEDIUM),
      instances: 1,
      engineVersion: upgraded ? '5.0.0' : '4.0.0',
      parameterGroup: documents[current]!,
      backup: { retention: cdk.Duration.days(upgraded ? 2 : 1) },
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
      dbClusterParameterGroupName: graphs[current]!.ref,
      backupRetentionPeriod: upgraded ? 2 : 1,
      deletionProtection: false,
    });
    graph.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const writer = new neptune.CfnDBInstance(this, 'GraphWriter', {
      dbClusterIdentifier: graph.ref,
      dbInstanceClass: 'db.t4g.medium',
    });
    writer.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Attached to the writer outside cdkd in phase 3b.
    const byHand = new neptune.CfnDBParameterGroup(this, 'GraphByHand', {
      family: 'neptune1.5',
      description: 'cdkd integ db-cluster-major-upgrade, attached by hand',
      parameters: {},
    });
    writer.addDependency(byHand);

    if (failing) {
      const refused = new sqs.CfnQueue(this, 'Refused', { messageRetentionPeriod: 5 });
      refused.node.addDependency(documentCluster, graph, writer);
    }
  }
}
