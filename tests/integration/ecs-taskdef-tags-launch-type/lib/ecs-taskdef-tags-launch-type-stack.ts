import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ecs from 'aws-cdk-lib/aws-ecs';

/**
 * AWS takes TrustedExecutionConfiguration only on MANAGED_INSTANCES + awsvpc; ISOLATED_SANDBOX
 * needs task memory.
 * covers: AWS::ECS::Cluster
 * covers: AWS::ECS::TaskDefinition
 * covers: AWS::ECS::Service
 */
export class EcsTaskdefTagsLaunchTypeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env.CDKD_TEST_UPDATE ?? '';
    const isUpdate = mode.includes('true');
    const isLaunchTypeRemoved = mode.includes('rm-lt');

    const cluster = new ecs.CfnCluster(this, 'Cluster');

    const taskDefinition = new ecs.CfnTaskDefinition(this, 'TaskDef', {
      requiresCompatibilities: ['EC2', 'EXTERNAL'],
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'app',
          image: 'public.ecr.aws/docker/library/busybox:latest',
          memory: 64,
          essential: true,
          command: ['sleep', '3600'],
        },
      ],
      tags: isUpdate
        ? [{ key: 'cdkd-5392', value: 'v2' }]
        : [
            { key: 'cdkd-5392', value: 'v1' },
            { key: 'cdkd-5392-gone', value: 'x' },
          ],
    });

    const service = new ecs.CfnService(this, 'Svc', {
      cluster: cluster.ref,
      taskDefinition: taskDefinition.ref,
      desiredCount: 0,
      ...(!isLaunchTypeRemoved && { launchType: isUpdate ? 'EXTERNAL' : 'EC2' }),
    });

    const isolatedTaskDefinition = new ecs.CfnTaskDefinition(this, 'IsolatedTaskDef', {
      requiresCompatibilities: ['MANAGED_INSTANCES'],
      networkMode: 'awsvpc',
      memory: '512',
      containerDefinitions: [
        {
          name: 'app',
          image: 'public.ecr.aws/docker/library/busybox:latest',
          memory: 64,
          essential: true,
        },
      ],
    });
    isolatedTaskDefinition.addPropertyOverride('TrustedExecutionConfiguration', {
      IsolationMode: 'ISOLATED_SANDBOX',
    });

    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.ref });
    new cdk.CfnOutput(this, 'TaskDefArn', { value: taskDefinition.ref });
    new cdk.CfnOutput(this, 'ServiceArn', { value: service.ref });
    new cdk.CfnOutput(this, 'IsolatedTaskDefArn', { value: isolatedTaskDefinition.ref });
  }
}
