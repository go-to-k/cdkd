import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/**
 * covers: AWS::ECS::CapacityProvider
 * covers: AWS::ECS::ClusterCapacityProviderAssociations
 * covers: AWS::AutoScaling::AutoScalingGroup
 */
export class AsgEcsCapacityRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      natGateways: 0,
      maxAzs: 2,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });
    const taskDefinition = new ecs.Ec2TaskDefinition(this, 'Task');
    taskDefinition.addContainer('main', {
      image: ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:stable'),
      command: ['sleep', '86400'],
      memoryLimitMiB: 64,
    });
    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new cdk.CfnOutput(this, 'TaskDefinitionArn', { value: taskDefinition.taskDefinitionArn });

    // allow-mode-gated-drop: the removal of the EC2 capacity IS the arm.
    if (process.env.CDKD_TEST_UPDATE === 'true') return;

    const launchTemplate = new ec2.LaunchTemplate(this, 'Lt', {
      instanceType: new ec2.InstanceType('t3.micro'),
      machineImage: ecs.EcsOptimizedImage.amazonLinux2023(),
      securityGroup: new ec2.SecurityGroup(this, 'Sg', { vpc }),
      associatePublicIpAddress: true,
      userData: ec2.UserData.forLinux(),
      role: new iam.Role(this, 'InstanceRole', {
        assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      }),
    });
    // The defaults turn managed termination protection on.
    const provider = new ecs.AsgCapacityProvider(this, 'Provider', {
      autoScalingGroup: new autoscaling.AutoScalingGroup(this, 'Asg', {
        vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        launchTemplate,
        minCapacity: 0,
        maxCapacity: 2,
      }),
    });
    cluster.addAsgCapacityProvider(provider);
    new ecs.Ec2Service(this, 'Service', {
      cluster,
      taskDefinition,
      desiredCount: 1,
      minHealthyPercent: 0,
      capacityProviderStrategies: [{ capacityProvider: provider.capacityProviderName, weight: 1 }],
    });
  }
}
