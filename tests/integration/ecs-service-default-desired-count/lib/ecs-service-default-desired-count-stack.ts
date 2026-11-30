import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';

// cdkd ECS Service created without DesiredCount (issue #7365).
//
// `@aws-cdk/aws-ecs:removeDefaultDesiredCount` (cdk.json; `cdk init` writes it
// into every new app) makes a service with no `desiredCount` synthesize no
// `DesiredCount`. CloudFormation creates it with 1; the ECS API refuses a
// REPLICA service without one ("DesiredCount is missing"), so cdkd's create
// failed until it sent CloudFormation's default.
//
// CDKD_TEST_UPDATE=true: change the container's environment (a new task
// definition revision), so the service is UPDATED with DesiredCount still
// omitted, which must keep the live count.
export class EcsServiceDefaultDesiredCountStack extends cdk.Stack {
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
      clusterName: 'cdkd-ecs-default-dc-test',
    });
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      cpu: 256,
      memoryLimitMiB: 512,
    });
    taskDefinition.addContainer('App', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:latest'),
      command: ['sleep', '3600'],
      environment: { PHASE: update ? 'update' : 'base' },
    });
    new ecs.FargateService(this, 'Svc', {
      cluster,
      taskDefinition,
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      minHealthyPercent: 0,
    });
  }
}
