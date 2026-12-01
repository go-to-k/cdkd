import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';

/**
 * Integ probe for go-to-k/cdkd#7510: a property an
 * `AWS::ApplicationAutoScaling::ScalableTarget` of the same stack writes on
 * another resource is that target's at runtime. `cdkd drift` reported a scaled
 * table's write capacity and a scaled service's desired count as drift, and
 * `drift --revert` lowered both to the template's initial values (the table
 * below the target's own MinCapacity).
 *
 * - A provisioned table (1 RCU / 1 WCU) with write auto scaling (min 2, max 5:
 *   registering the target already raises it to 2) and a GSI `gsi` with its
 *   own write auto scaling (min 1, max 5).
 * - An ECS Fargate service (desiredCount 1) with task-count auto scaling
 *   (min 1, max 4), in a public-subnet-only VPC (no NAT gateway).
 * No scaling policy: Application Auto Scaling then never moves a value on its
 * own, so the out-of-band changes `verify.sh` makes (the same `UpdateTable` /
 * `UpdateService` calls a scaling activity makes) stay put while it asserts.
 *
 * covers: AWS::ApplicationAutoScaling::ScalableTarget
 * covers: AWS::DynamoDB::Table
 * covers: AWS::ECS::Service
 */
export class DriftRevertAutoscalingStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PROVISIONED,
      readCapacity: 1,
      writeCapacity: 1,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    table.addGlobalSecondaryIndex({
      indexName: 'gsi',
      partitionKey: { name: 'gk', type: dynamodb.AttributeType.STRING },
      readCapacity: 1,
      writeCapacity: 1,
    });
    table.autoScaleWriteCapacity({ minCapacity: 2, maxCapacity: 5 });
    table.autoScaleGlobalSecondaryIndexWriteCapacity('gsi', { minCapacity: 1, maxCapacity: 5 });

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });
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
      desiredCount: 1,
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      minHealthyPercent: 0,
    });
    service.autoScaleTaskCount({ minCapacity: 1, maxCapacity: 4 });

    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new cdk.CfnOutput(this, 'ServiceName', { value: service.serviceName });
  }
}
