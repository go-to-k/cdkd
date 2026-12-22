import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ecs from 'aws-cdk-lib/aws-ecs';

/**
 * covers: AWS::ECS::Cluster
 * covers: AWS::ECS::ClusterCapacityProviderAssociations
 */
export class DriftEcsCapacityAssociationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const cluster = new ecs.CfnCluster(this, 'Cluster', {
      clusterSettings: [{ name: 'containerInsights', value: 'disabled' }],
      tags: [{ key: 'phase', value: modes.includes('tag') ? '2' : '1' }],
    });

    // allow-mode-gated-drop: the removal IS the arm (its delete detaches the providers, and the deploy must prune the cluster's baseline).
    if (!modes.includes('noassoc')) {
      new ecs.CfnClusterCapacityProviderAssociations(this, 'Association', {
        cluster: cluster.ref,
        capacityProviders: modes.includes('spot') ? ['FARGATE', 'FARGATE_SPOT'] : ['FARGATE'],
        defaultCapacityProviderStrategy: [{ capacityProvider: 'FARGATE', weight: 1, base: 0 }],
      });
    }

    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.ref });
  }
}
