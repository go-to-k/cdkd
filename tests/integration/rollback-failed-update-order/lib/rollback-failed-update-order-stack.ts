import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns';
import * as logs from 'aws-cdk-lib/aws-logs';

function publicVpc(scope: Construct, maxAzs: number): ec2.Vpc {
  return new ec2.Vpc(scope, 'Vpc', {
    maxAzs,
    natGateways: 0,
    subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
  });
}

/** CDKD_TEST_UPDATE=true moves the health check to a path the web server does not serve. */
export class UpdateOrderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const service = new ecsPatterns.ApplicationLoadBalancedFargateService(this, 'Svc', {
      vpc: publicVpc(this, 2),
      assignPublicIp: true,
      desiredCount: 1,
      minHealthyPercent: 100,
      circuitBreaker: { rollback: false },
      healthCheckGracePeriod: cdk.Duration.seconds(20),
      taskImageOptions: {
        image: ecs.ContainerImage.fromRegistry('public.ecr.aws/nginx/nginx:stable'),
        environment: { RELEASE: update ? '2' : '1' },
        logDriver: ecs.LogDrivers.awsLogs({
          streamPrefix: 'web',
          logGroup: new logs.LogGroup(this, 'Logs', { removalPolicy: cdk.RemovalPolicy.DESTROY }),
        }),
      },
    });
    service.targetGroup.configureHealthCheck({
      path: update ? '/no-such-page' : '/',
      interval: cdk.Duration.seconds(10),
      timeout: cdk.Duration.seconds(5),
      healthyThresholdCount: 2,
    });
    service.targetGroup.setAttribute('deregistration_delay.timeout_seconds', '5');
  }
}

/** A first deploy whose task is not healthy in time and takes two minutes to stop. */
export class FirstDeployStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef');
    taskDefinition.addContainer('App', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:stable'),
      command: ['sh', '-c', "trap '' TERM; while true; do sleep 1; done"],
      healthCheck: {
        command: ['CMD-SHELL', 'exit 1'],
        startPeriod: cdk.Duration.seconds(300),
      },
      stopTimeout: cdk.Duration.seconds(120),
    });
    new ecs.FargateService(this, 'Svc', {
      cluster: new ecs.Cluster(this, 'Cluster', {
        vpc: publicVpc(this, 1),
        clusterName: 'cdkd-rollback-first-service-deploy',
      }),
      taskDefinition,
      desiredCount: 1,
      minHealthyPercent: 100,
      assignPublicIp: true,
    });
  }
}
