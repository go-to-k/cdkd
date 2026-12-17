import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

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
//
// go-to-k/cdkd#8545: the service declares no ServiceConnectConfiguration.
// verify.sh's Phase 2b turns Service Connect on out of band (in the HTTP
// namespace below, which nothing in the template wires to the service) and
// asserts `cdkd drift` reports it and `drift --revert` turns it off.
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
      // A named port for Phase 2b's out-of-band Service Connect (go-to-k/cdkd#8545).
      portMappings: [{ containerPort: 80, name: 'web' }],
    });
    const service = new ecs.FargateService(this, 'Svc', {
      cluster,
      taskDefinition,
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      minHealthyPercent: 0,
    });
    // go-to-k/cdkd#8545: the namespace Phase 2b enables Service Connect in.
    // The service is deleted first, so the Cloud Map service ECS registered in
    // it is gone before the namespace is.
    const namespace = new servicediscovery.HttpNamespace(this, 'Namespace8545', {
      name: 'cdkd-ecs-default-dc-8545',
    });
    service.node.addDependency(namespace);
    new cdk.CfnOutput(this, 'NamespaceArn', { value: namespace.namespaceArn });
  }
}
