import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';
import type { Construct } from 'constructs';

/**
 * An L1 ECS cluster whose capacity providers and `containerInsights` setting
 * change in the same update (issue #6562).
 *
 * `PutClusterCapacityProviders` leaves the cluster's attachments
 * `UPDATE_IN_PROGRESS` for a few seconds, and ECS refuses the `UpdateCluster`
 * cdkd sends for the settings meanwhile. cdkd now waits for the attachments
 * between the two calls, and sends the Put only when the providers changed.
 *
 * Three shapes, selected per phase by verify.sh:
 *   - base (no env):                  [FARGATE], containerInsights disabled
 *   - CDKD_TEST_UPDATE=true:          [FARGATE, FARGATE_SPOT], enabled
 *   - ... plus CDKD_TEST_SETTINGS_ONLY=true: the same providers, enhanced
 *   - CDKD_TEST_NO_PROVIDERS=true:    neither property declared, disabled;
 *     CloudFormation clears both lists then, and so must cdkd
 *   - CDKD_TEST_KEEP=true (issue #7505): no providers, containerInsights
 *     enabled, an HTTP namespace as the Service Connect default, exec
 *     logging NONE
 *   - ... plus CDKD_TEST_REMOVAL=true: ClusterSettings and
 *     ServiceConnectDefaults removed, exec logging DEFAULT. CloudFormation
 *     keeps both removed values, and so must cdkd; the logging change proves
 *     UpdateCluster was sent
 *
 * covers: AWS::ECS::Cluster, AWS::ServiceDiscovery::HttpNamespace
 */
export class EcsClusterCapacitySettingsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';
    const settingsOnly = updating && process.env.CDKD_TEST_SETTINGS_ONLY === 'true';

    const keep = process.env.CDKD_TEST_KEEP === 'true';
    if (keep) {
      const removed = process.env.CDKD_TEST_REMOVAL === 'true';
      const namespace = new servicediscovery.CfnHttpNamespace(this, 'Namespace', {
        name: `${this.stackName.toLowerCase()}-ns`,
      });
      const cluster = new ecs.CfnCluster(this, 'Cluster', {
        configuration: {
          executeCommandConfiguration: { logging: removed ? 'DEFAULT' : 'NONE' },
        },
        ...(!removed && {
          clusterSettings: [{ name: 'containerInsights', value: 'enabled' }],
          serviceConnectDefaults: { namespace: namespace.attrArn },
        }),
      });
      // Destroy deletes the cluster before the namespace it may still name.
      cluster.addDependency(namespace);
      cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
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
