import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as sqs from 'aws-cdk-lib/aws-sqs';

// cdkd ECS Service rollback over an added deployment circuit breaker
// (issue #7278).
//
// Base: a Fargate service (desired count 0) with no circuit breaker.
// CDKD_TEST_UPDATE=true: add `circuitBreaker: { rollback: true }` and change
//   the healthy percentages.
// CDKD_TEST_FAIL=true: also declare a queue AWS rejects (retention out of
//   range), ordered after the service, so the service update lands first and
//   the rollback then reverts it.
//
// UpdateService keeps a breaker it is not sent, and the restored template
// declares none. Before the fix the rollback left the breaker enabled, where
// CloudFormation's rollback turns it back off.
export class EcsServiceCircuitBreakerRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';

    // Minimal VPC (1 AZ, no NAT gateway).
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: 'cdkd-ecs-cb-rollback-test',
    });
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      cpu: 256,
      memoryLimitMiB: 512,
    });
    taskDefinition.addContainer('App', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:latest'),
      command: ['sleep', '3600'],
    });
    const service = new ecs.FargateService(this, 'Svc', {
      cluster,
      taskDefinition,
      desiredCount: 0,
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      minHealthyPercent: update ? 50 : 100,
      maxHealthyPercent: update ? 150 : 200,
      circuitBreaker: update ? { rollback: true } : undefined,
    });

    if (process.env.CDKD_TEST_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(service);
    }
  }
}
