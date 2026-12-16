import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns';
import { Construct } from 'constructs';

const IMAGE = 'public.ecr.aws/docker/library/busybox:stable';

/** A busybox httpd that starts serving /health only after `delay` seconds. */
function lateServer(port: number, delay: number): string[] {
  return [
    'sh',
    '-c',
    `echo cdkd-fixture-server-starting && sleep ${delay} && mkdir -p /www && echo ok > /www/health && exec httpd -f -p ${port} -h /www`,
  ];
}

/**
 * Fixture stack for `cdkd local run-task --detach`'s health wait
 * (go-to-k/cdkd#8403). Nothing is deployed: the integ runs the synthesized
 * task definitions locally.
 *
 * - `AlbReadyTask` / `AlbNeverTask`: Fargate tasks with NO container
 *   HealthCheck, each behind an `ApplicationLoadBalancedFargateService` whose
 *   target group health-checks a path. The ready one serves `/health` after a
 *   delay; the never one is checked on `/missing`, which busybox answers 404.
 * - `AlbCrashTask`: the same shape, whose container exits 3 before serving.
 * - `HealthCheckTask`: a bridge task whose container HealthCheck passes once
 *   the same late server answers.
 */
export class LocalRunTaskWaitStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', { maxAzs: 2, natGateways: 0 });
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });

    const albService = (name: string, port: number, path: string, command: string[]): void => {
      const taskDefinition = new ecs.FargateTaskDefinition(this, `${name}Task`, {
        cpu: 256,
        memoryLimitMiB: 512,
      });
      taskDefinition.addContainer('web', {
        image: ecs.ContainerImage.fromRegistry(IMAGE),
        command,
        portMappings: [{ containerPort: port, protocol: ecs.Protocol.TCP }],
      });
      const service = new ecsPatterns.ApplicationLoadBalancedFargateService(this, `${name}Service`, {
        cluster,
        taskDefinition,
        assignPublicIp: true,
        taskSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      });
      service.targetGroup.configureHealthCheck({ path });
    };
    albService('AlbReady', 18481, '/health', lateServer(18481, 8));
    albService('AlbNever', 18482, '/missing', lateServer(18482, 8));
    albService('AlbCrash', 18484, '/health', [
      'sh',
      '-c',
      'echo cdkd-fixture-crashing && sleep 3 && exit 3',
    ]);

    const hcTask = new ecs.TaskDefinition(this, 'HealthCheckTask', {
      compatibility: ecs.Compatibility.EC2,
      networkMode: ecs.NetworkMode.BRIDGE,
    });
    hcTask.addContainer('web', {
      image: ecs.ContainerImage.fromRegistry(IMAGE),
      command: lateServer(18483, 8),
      essential: true,
      memoryReservationMiB: 32,
      portMappings: [{ containerPort: 18483, hostPort: 18483, protocol: ecs.Protocol.TCP }],
      healthCheck: {
        command: ['CMD-SHELL', 'wget -q -O /dev/null http://127.0.0.1:18483/health || exit 1'],
        interval: cdk.Duration.seconds(5),
        timeout: cdk.Duration.seconds(2),
        retries: 10,
      },
    });
  }
}
