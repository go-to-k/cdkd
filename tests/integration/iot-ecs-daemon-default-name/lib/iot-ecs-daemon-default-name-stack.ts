import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as iot from 'aws-cdk-lib/aws-iot';
import type { Construct } from 'constructs';

/**
 * covers: AWS::IoT::MitigationAction
 * covers: AWS::ECS::Daemon
 */
export class IotEcsDaemonDefaultNameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';

    // No names on purpose: Cloud Control's handlers for these types fail without one.
    const actionRole = new iam.Role(this, 'ActionRole', {
      assumedBy: new iam.ServicePrincipal('iot.amazonaws.com'),
    });
    new iot.CfnMitigationAction(this, 'Action', {
      roleArn: actionRole.roleArn,
      actionParams: {
        addThingsToThingGroupParams: {
          thingGroupNames: ['cdkd-integ-9115-quarantine'],
          overrideDynamicGroups: updating,
        },
      },
    });

    // The daemon needs a Managed Instances capacity provider; with no task to place, ECS
    // launches no instance.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      natGateways: 0,
      maxAzs: 2,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const securityGroup = new ec2.SecurityGroup(this, 'InstanceSg', { vpc });
    const cluster = new ecs.CfnCluster(this, 'Cluster');
    const infrastructureRole = new iam.Role(this, 'InfrastructureRole', {
      assumedBy: new iam.ServicePrincipal('ecs.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          'AmazonECSInfrastructureRolePolicyForManagedInstances'
        ),
      ],
    });
    const instanceRole = new iam.Role(this, 'InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
    });
    const instanceProfile = new iam.InstanceProfile(this, 'InstanceProfile', { role: instanceRole });
    const capacityProvider = new ecs.CfnCapacityProvider(this, 'Provider', {
      clusterName: cluster.ref,
      managedInstancesProvider: {
        infrastructureRoleArn: infrastructureRole.roleArn,
        instanceLaunchTemplate: {
          ec2InstanceProfileArn: instanceProfile.instanceProfileArn,
          networkConfiguration: {
            subnets: vpc.isolatedSubnets.map((s) => s.subnetId),
            securityGroups: [securityGroup.securityGroupId],
          },
        },
      },
    });
    const taskDefinition = new ecs.CfnDaemonTaskDefinition(this, 'DaemonTask', {
      family: 'cdkd-integ-9115',
      cpu: '128',
      memory: '128',
      containerDefinitions: [
        { name: 'main', image: 'public.ecr.aws/docker/library/busybox:stable', memory: 64 },
      ],
    });
    new ecs.CfnDaemon(this, 'Daemon', {
      clusterArn: cluster.attrArn,
      daemonTaskDefinitionArn: taskDefinition.ref,
      capacityProviderArns: [
        this.formatArn({
          service: 'ecs',
          resource: 'capacity-provider',
          resourceName: capacityProvider.ref,
        }),
      ],
    });
  }
}
