import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Construct } from 'constructs';

/** Must match `PULL_REPO` in verify.sh. */
export const PULL_REPO_NAME = 'cdkd-local-start-service-pull-fixture';

/** covers: AWS::ECS::Service */
export class LocalStartServiceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const cluster = new ecs.CfnCluster(this, 'Cluster', {
      clusterName: 'cdkd-local-start-service-fixture',
    });

    const taskDef = new ecs.CfnTaskDefinition(this, 'WebTask', {
      family: 'cdkd-local-start-service-web',
      networkMode: 'bridge',
      containerDefinitions: [
        {
          name: 'web',
          image: 'public.ecr.aws/docker/library/busybox:1.36',
          essential: true,
          entryPoint: ['/bin/sh', '-c'],
          command: [
            'i=0; while true; do echo "heartbeat $i from $(hostname)"; i=$((i+1)); sleep 5; done',
          ],
          memoryReservation: 16,
        },
      ],
    });

    new ecs.CfnService(this, 'WebService', {
      cluster: cluster.ref,
      taskDefinition: taskDef.ref,
      desiredCount: 2,
      launchType: 'EC2',
    });

    const pullService = (id: string, host: string): void => {
      const td = new ecs.CfnTaskDefinition(this, `${id}Task`, {
        family: `cdkd-local-start-service-${id.toLowerCase()}`,
        networkMode: 'bridge',
        containerDefinitions: [
          {
            name: 'web',
            image: cdk.Fn.sub(`${host}/${PULL_REPO_NAME}:latest`),
            essential: true,
            entryPoint: ['/bin/sh', '-c'],
            command: ['while true; do echo "heartbeat from $(hostname)"; sleep 5; done'],
            memoryReservation: 16,
          },
        ],
      });
      new ecs.CfnService(this, id, {
        cluster: cluster.ref,
        taskDefinition: td.ref,
        desiredCount: 1,
        launchType: 'EC2',
      });
    };
    pullService('PullDualStackService', '${AWS::AccountId}.dkr-ecr.${AWS::Region}.on.aws');
    pullService(
      'PullFipsService',
      '${AWS::AccountId}.dkr.ecr-fips.${AWS::Region}.amazonaws.com'
    );
  }
}

/**
 * Only this stack is deployed (the ECS one never stabilizes); the fixed name avoids needing
 * `--from-state`.
 */
export class LocalStartServicePullRepoStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new ecr.Repository(this, 'PullRepo', {
      repositoryName: PULL_REPO_NAME,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: true,
    });
  }
}
