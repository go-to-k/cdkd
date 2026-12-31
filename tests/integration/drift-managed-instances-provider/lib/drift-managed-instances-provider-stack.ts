import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';

/**
 * covers: AWS::ECS::CapacityProvider
 */
export class DriftManagedInstancesProviderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });
    // PropagateTags stays undeclared: AWS fills it in on the first update.
    const provider = new ecs.ManagedInstancesCapacityProvider(this, 'Provider', {
      subnets: vpc.publicSubnets,
      securityGroups: [new ec2.SecurityGroup(this, 'Sg', { vpc })],
      instanceRequirements: {
        vCpuCountMin: 1,
        vCpuCountMax: process.env.CDKD_TEST_UPDATE === 'true' ? 3 : 2,
        memoryMin: cdk.Size.gibibytes(1),
        memoryMax: cdk.Size.gibibytes(8),
      },
    });
    cluster.addManagedInstancesCapacityProvider(provider);

    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new cdk.CfnOutput(this, 'ProviderName', { value: provider.capacityProviderName });
  }
}
