import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';

export class EcsServiceCrashLoopStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const broken = process.env.CDKD_TEST_BROKEN === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: 'cdkd-ecs-crash-loop-test',
    });
    const addService = (id: string, container: Omit<ecs.ContainerDefinitionOptions, 'image'>) => {
      const taskDefinition = new ecs.FargateTaskDefinition(this, `${id}TaskDef`, {
        cpu: 256,
        memoryLimitMiB: 512,
      });
      taskDefinition.addContainer('App', {
        image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:latest'),
        ...container,
      });
      new ecs.FargateService(this, id, {
        cluster,
        taskDefinition,
        serviceName: `cdkd-ecs-crash-loop-${id.toLowerCase()}`,
        desiredCount: 1,
        assignPublicIp: true,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        minHealthyPercent: 100,
        maxHealthyPercent: 200,
        // Without a breaker ECS itself completes the rollout of a container that exits at start.
        circuitBreaker: id === 'Exiting' ? { rollback: false } : undefined,
      });
    };
    addService('Exiting', { command: ['sh', '-c', broken ? 'exit 3' : 'sleep 3600'] });
    addService('Unhealthy', {
      command: ['sleep', '3600'],
      healthCheck: {
        command: ['CMD-SHELL', broken ? 'exit 1' : 'exit 0'],
        interval: cdk.Duration.seconds(30),
        retries: 5,
      },
    });
  }
}
