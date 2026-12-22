import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * FailingQueue never creates on purpose (retention 30 is below SQS's minimum 60). HookRole must be
 * created by the same deploy as its hooks.
 * covers: AWS::AutoScaling::AutoScalingGroup
 * covers: AWS::EC2::LaunchTemplate
 * covers: AWS::AutoScaling::LifecycleHook
 */
const HOOK_QUEUE_NAME = 'cdkd-asg-update-policy-hook';
// IAM names are global: the region suffix keeps runs in two regions apart.
const HOOK_ROLE_NAME = `cdkd-asg-update-policy-hook-role-${cdk.Aws.REGION}`;
const HOOK_LT_NAME = 'cdkd-asg-update-policy-hook';
const HOOK_SPEC_NAME = 'cdkd-hook-spec';
const HOOK_CC_NAME = 'cdkd-hook-cc';

export class AsgUpdatePolicyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_ASG_PHASE ?? '1';
    const rollingMarker = `v${phase}`;
    const replacingMarker = phase === '3' ? 'v2' : phase === '5' ? 'v4' : `v${phase}`;
    cdk.Tags.of(this).add('cdkd-integ', 'asg-update-policy');

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [
        { name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });

    const rolling = this.group(
      vpc,
      'Rolling',
      rollingMarker,
      phase === '5'
        ? {
            autoScalingScheduledAction: { ignoreUnmodifiedGroupSizeProperties: true },
            // Set through an override: not every aws-cdk-lib version types
            // `autoScalingInstanceRefresh`.
          }
        : {
            autoScalingScheduledAction: { ignoreUnmodifiedGroupSizeProperties: true },
            autoScalingRollingUpdate: {
              maxBatchSize: 1,
              minInstancesInService: 0,
              pauseTime: 'PT0S',
            },
          }
    );
    if (phase === '5') {
      rolling.addOverride('UpdatePolicy.AutoScalingInstanceRefresh', {
        Strategy: 'Rolling',
        Preferences: { MinHealthyPercentage: 0, MaxHealthyPercentage: 100, InstanceWarmup: 0, SkipMatching: false },
      });
    }
    const replacing = this.group(vpc, 'Replacing', replacingMarker, {
      autoScalingScheduledAction: { ignoreUnmodifiedGroupSizeProperties: true },
      autoScalingReplacingUpdate: { willReplace: true },
    });
    // A simple policy no alarm invokes: target tracking could scale out and break verify.sh's
    // one-instance checks.
    const policy = new autoscaling.CfnScalingPolicy(this, 'ReplacingCpu', {
      autoScalingGroupName: replacing.ref,
      policyType: 'SimpleScaling',
      adjustmentType: 'ChangeInCapacity',
      scalingAdjustment: 1,
    });
    policy.overrideLogicalId('ReplacingCpu');

    this.hookGroup(vpc);

    if (phase === '3') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 30 });
      failing.overrideLogicalId('FailingQueue');
      failing.addDependency(rolling);
    }
  }

  private hookGroup(vpc: ec2.IVpc): void {
    const queue = new sqs.CfnQueue(this, 'HookQueue', { queueName: HOOK_QUEUE_NAME });
    queue.overrideLogicalId('HookQueue');
    queue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // Inline policy, not a separate AWS::IAM::Policy, so the hooks wait on the role's create and
    // nothing else.
    const role = new iam.CfnRole(this, 'HookRole', {
      roleName: HOOK_ROLE_NAME,
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'autoscaling.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
      policies: [
        {
          policyName: 'publish',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Action: ['sqs:SendMessage', 'sqs:GetQueueUrl'],
                Resource: queue.attrArn,
              },
            ],
          },
        },
      ],
    });
    role.overrideLogicalId('HookRole');
    role.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const hook = {
      lifecycleTransition: 'autoscaling:EC2_INSTANCE_LAUNCHING',
      notificationTargetArn: queue.attrArn,
      roleArn: role.attrArn,
      heartbeatTimeout: 30,
      defaultResult: 'CONTINUE',
    };
    const asg = new autoscaling.CfnAutoScalingGroup(this, 'HookAsg', {
      minSize: '0',
      maxSize: '0',
      vpcZoneIdentifier: vpc.isolatedSubnets.map((s) => s.subnetId),
      launchTemplate: {
        launchTemplateId: this.hookLaunchTemplate().ref,
        version: '$Latest',
      },
      lifecycleHookSpecificationList: [{ lifecycleHookName: HOOK_SPEC_NAME, ...hook }],
    });
    asg.overrideLogicalId('HookAsg');
    const ccHook = new autoscaling.CfnLifecycleHook(this, 'HookCc', {
      autoScalingGroupName: asg.ref,
      lifecycleHookName: HOOK_CC_NAME,
      ...hook,
    });
    ccHook.overrideLogicalId('HookCc');
  }

  private hookLaunchTemplate(): ec2.CfnLaunchTemplate {
    const lt = new ec2.CfnLaunchTemplate(this, 'HookLt', {
      launchTemplateName: HOOK_LT_NAME,
      launchTemplateData: {
        instanceType: 't3.micro',
        imageId: ec2.MachineImage.latestAmazonLinux2023().getImage(this).imageId,
      },
    });
    lt.overrideLogicalId('HookLt');
    return lt;
  }

  private group(
    vpc: ec2.IVpc,
    name: string,
    marker: string,
    updatePolicy: cdk.CfnUpdatePolicy
  ): autoscaling.CfnAutoScalingGroup {
    const userData = ec2.UserData.forLinux();
    userData.addCommands(`echo "cdkd-asg-update-policy ${name} ${marker}"`);
    const lt = new ec2.LaunchTemplate(this, `${name}Lt`, {
      launchTemplateName: `cdkd-asg-update-policy-${name.toLowerCase()}`,
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      userData,
    });
    (lt.node.defaultChild as ec2.CfnLaunchTemplate).overrideLogicalId(`${name}Lt`);
    const asg = new autoscaling.AutoScalingGroup(this, `${name}Asg`, {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      launchTemplate: lt,
      minCapacity: 1,
      maxCapacity: 2,
    });
    const cfn = asg.node.defaultChild as autoscaling.CfnAutoScalingGroup;
    cfn.overrideLogicalId(`${name}Asg`);
    cfn.cfnOptions.updatePolicy = updatePolicy;
    return cfn;
  }
}
