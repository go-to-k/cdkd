import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type { Construct } from 'constructs';

export interface AsgDestroyRunningInstancesStackProps extends cdk.StackProps {
  readonly protectedFromScaleIn: boolean;
}

/**
 * covers: AWS::AutoScaling::AutoScalingGroup
 * covers: AWS::EC2::LaunchTemplate
 */
export class AsgDestroyRunningInstancesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AsgDestroyRunningInstancesStackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      natGateways: 0,
      maxAzs: 1,
      restrictDefaultSecurityGroup: false,
      subnetConfiguration: [{ name: 'iso', subnetType: ec2.SubnetType.PRIVATE_ISOLATED }],
    });
    const launchTemplate = new ec2.LaunchTemplate(this, 'Lt', {
      instanceType: new ec2.InstanceType('t4g.nano'),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({
        cpuType: ec2.AmazonLinuxCpuType.ARM_64,
      }),
    });
    const group = new autoscaling.AutoScalingGroup(this, 'Asg', {
      autoScalingGroupName: `${id}-asg`,
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      launchTemplate,
      minCapacity: 1,
      maxCapacity: 1,
      desiredCapacity: 1,
      newInstancesProtectedFromScaleIn: props.protectedFromScaleIn,
    });
    if (props.protectedFromScaleIn) {
      // AWS refuses ForceDelete while this trigger is `retain`.
      const cfnGroup = group.node.defaultChild as autoscaling.CfnAutoScalingGroup;
      cfnGroup.addPropertyOverride('LifecycleHookSpecificationList', [
        {
          LifecycleHookName: 'terminating',
          LifecycleTransition: 'autoscaling:EC2_INSTANCE_TERMINATING',
          DefaultResult: 'ABANDON',
          HeartbeatTimeout: 60,
        },
      ]);
      cfnGroup.addPropertyOverride('InstanceLifecyclePolicy', {
        RetentionTriggers: { TerminateHookAbandon: 'retain' },
      });
    }
  }
}
