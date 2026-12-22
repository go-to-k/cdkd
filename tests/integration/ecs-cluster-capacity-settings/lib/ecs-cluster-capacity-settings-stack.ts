import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** covers: AWS::ECS::Cluster, AWS::ServiceDiscovery::HttpNamespace */
export class EcsClusterCapacitySettingsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';
    const settingsOnly = updating && process.env.CDKD_TEST_SETTINGS_ONLY === 'true';

    const keep = process.env.CDKD_TEST_KEEP === 'true';
    if (keep) {
      const removed = process.env.CDKD_TEST_REMOVAL === 'true';
      const noConfig = removed && process.env.CDKD_TEST_NO_CONFIG === 'true';
      const failing = noConfig && process.env.CDKD_TEST_ROLLBACK === 'true';
      const execNone = removed && process.env.CDKD_TEST_EXEC_NONE === 'true';
      const emptySettings = removed && process.env.CDKD_TEST_EMPTY_SETTINGS === 'true';
      const namespace = new servicediscovery.CfnHttpNamespace(this, 'Namespace', {
        name: `${this.stackName.toLowerCase()}-ns`,
      });
      const cluster = new ecs.CfnCluster(this, 'Cluster', {
        ...((!noConfig || failing || emptySettings) && {
          configuration: {
            executeCommandConfiguration: {
              logging:
                failing || emptySettings ? 'DEFAULT' : removed && !execNone ? 'DEFAULT' : 'NONE',
            },
          },
        }),
        ...(!removed && {
          clusterSettings: [{ name: 'containerInsights', value: 'enabled' }],
          serviceConnectDefaults: { namespace: namespace.attrArn },
        }),
        ...(emptySettings && { clusterSettings: [] }),
      });
      // Makes destroy delete the cluster before the namespace it may still name.
      cluster.addDependency(namespace);
      cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      if (failing) {
        // SQS refuses retention under 60 s; created after the cluster, so its update lands before
        // the rollback.
        const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
        doomed.addDependency(cluster);
      }
      new cdk.CfnOutput(this, 'ClusterName', { value: cluster.ref });
      new cdk.CfnOutput(this, 'NamespaceArn', { value: namespace.attrArn });
      return;
    }

    const noProviders = process.env.CDKD_TEST_NO_PROVIDERS === 'true';
    const insights = noProviders
      ? 'disabled'
      : settingsOnly
        ? 'enhanced'
        : updating
          ? 'enabled'
          : 'disabled';

    const cluster = new ecs.CfnCluster(this, 'Cluster', {
      ...(!noProviders && {
        capacityProviders: updating ? ['FARGATE', 'FARGATE_SPOT'] : ['FARGATE'],
        defaultCapacityProviderStrategy: updating
          ? [
              { capacityProvider: 'FARGATE', weight: 1, base: 1 },
              { capacityProvider: 'FARGATE_SPOT', weight: 2 },
            ]
          : [{ capacityProvider: 'FARGATE', weight: 1 }],
      }),
      clusterSettings: [{ name: 'containerInsights', value: insights }],
    });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.ref });
  }
}
