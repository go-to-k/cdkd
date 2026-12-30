import * as cdk from 'aws-cdk-lib';
import * as codedeploy from 'aws-cdk-lib/aws-codedeploy';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import type { Construct } from 'constructs';

/**
 * covers: AWS::ECS::Service
 * covers: AWS::CodeDeploy::DeploymentGroup
 */
export class EcsCodeDeployMovedStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
      restrictDefaultSecurityGroup: false,
    });
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'Task', {
      cpu: 256,
      memoryLimitMiB: 512,
    });
    taskDefinition.addContainer('web', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/nginx/nginx:alpine'),
      portMappings: [{ containerPort: 80 }],
    });
    const service = new ecs.FargateService(this, 'Service', {
      cluster,
      taskDefinition,
      desiredCount: 1,
      assignPublicIp: true,
      minHealthyPercent: 100,
      deploymentController: { type: ecs.DeploymentControllerType.CODE_DEPLOY },
      healthCheckGracePeriod: cdk.Duration.seconds(update ? 90 : 60),
    });

    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', { vpc, internetFacing: true });
    const targetGroup = (name: string) =>
      new elbv2.ApplicationTargetGroup(this, name, {
        vpc,
        port: 80,
        targetType: elbv2.TargetType.IP,
        deregistrationDelay: cdk.Duration.seconds(5),
        healthCheck: {
          interval: cdk.Duration.seconds(6),
          timeout: cdk.Duration.seconds(3),
          healthyThresholdCount: 2,
        },
      });
    const blue = targetGroup('Blue');
    const green = targetGroup('Green');
    service.attachToApplicationTargetGroup(blue);
    const listener = alb.addListener('Prod', { port: 80, defaultTargetGroups: [blue] });
    const testListener = alb.addListener('Test', {
      port: 8080,
      protocol: elbv2.ApplicationProtocol.HTTP,
      defaultTargetGroups: [green],
    });
    service.node.addDependency(listener);
    service.connections.allowFrom(alb, ec2.Port.tcp(80));

    const group = new codedeploy.EcsDeploymentGroup(this, 'Group', {
      service,
      deploymentConfig: codedeploy.EcsDeploymentConfig.ALL_AT_ONCE,
      blueGreenDeploymentConfig: {
        blueTargetGroup: blue,
        greenTargetGroup: green,
        listener,
        testListener,
      },
    });
    for (const [name, value] of Object.entries({
      ClusterName: cluster.clusterName,
      ServiceName: service.serviceName,
      TaskArn: taskDefinition.taskDefinitionArn,
      AppName: group.application.applicationName,
      GroupName: group.deploymentGroupName,
    })) {
      new cdk.CfnOutput(this, name, { value });
    }
  }
}
