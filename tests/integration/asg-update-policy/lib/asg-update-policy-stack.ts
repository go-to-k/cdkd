import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * `cdkd deploy --update-policy` on Auto Scaling groups (go-to-k/cdkd#6437,
 * go-to-k/cdkd#6457).
 *
 * covers: AWS::AutoScaling::AutoScalingGroup
 * covers: AWS::EC2::LaunchTemplate
 * covers: AWS::AutoScaling::LifecycleHook
 *
 * Two groups of ONE t3.micro each (MinSize 1, MaxSize 2), every instance in one isolated subnet:
 *
 * - `RollingAsg` declares `AutoScalingRollingUpdate` (MaxBatchSize 1,
 *   MinInstancesInService 0, PauseTime PT0S: terminate-then-launch, no warmup,
 *   so a refresh of one instance stays short).
 * - `ReplacingAsg` declares `AutoScalingReplacingUpdate` (`WillReplace: true`).
 *
 * Both also declare `AutoScalingScheduledAction`, as the CDK L2 does by
 * default. Each group has its own launch template whose user data carries a
 * marker that `CDKD_ASG_PHASE` changes, so a phase bumps the template's
 * version, which the group reads through `Fn::GetAtt LatestVersionNumber`
 * (verify.sh reads the version numbers from AWS; a rollback adds one too):
 *
 * | phase | RollingLt marker | ReplacingLt marker | FailingQueue |
 * | --- | --- | --- | --- |
 * | 1 (unset) | v1 | v1 | - |
 * | 2 | v2 | v2 | - |
 * | 3 | v3 | v2 (unchanged) | present (fails to create, after RollingAsg) |
 * | 4 | v4 | v4 | - |
 * | 5 | v5, `AutoScalingInstanceRefresh` instead of the rolling update | v4 (unchanged) | - |
 *
 * `ReplacingAsg` also has a simple scaling policy, a reader of the
 * group by `Ref`: a replacement must re-create it on the new group. Every
 * taggable resource carries the `cdkd-integ` tag, so verify.sh's cleanup finds
 * what a failed run leaves.
 *
 * `HookAsg` (go-to-k/cdkd#8049) is a third group, empty (MinSize / MaxSize
 * 0), carrying two lifecycle hooks that notify `HookQueue` as `HookRole`:
 * one through its own `LifecycleHookSpecificationList` (the SDK provider's
 * `CreateAutoScalingGroup`) and one `AWS::AutoScaling::LifecycleHook`
 * (Cloud Control). Auto Scaling publishes a test message as the role when a
 * hook is put, and the role is created in the SAME first deploy, seconds
 * before: a build that does not retry "Unable to publish test message to
 * notification target" fails phase 1. The group never launches an
 * instance, so the hooks never delay the other phases. Every phase declares
 * the three unchanged.
 *
 * `FailingQueue` is gated on its own phase on purpose: it never exists in AWS
 * (`MessageRetentionPeriod` 30 is below SQS's minimum of 60), so it is absent
 * from every other phase's template by design.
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
            // Set through an override below: not every aws-cdk-lib version
            // types `autoScalingInstanceRefresh` on CfnUpdatePolicy.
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
      // One instance: terminate first (MinHealthyPercentage 0), no warmup.
      rolling.addOverride('UpdatePolicy.AutoScalingInstanceRefresh', {
        Strategy: 'Rolling',
        Preferences: { MinHealthyPercentage: 0, MaxHealthyPercentage: 100, InstanceWarmup: 0, SkipMatching: false },
      });
    }
    const replacing = this.group(vpc, 'Replacing', replacingMarker, {
      autoScalingScheduledAction: { ignoreUnmodifiedGroupSizeProperties: true },
      autoScalingReplacingUpdate: { willReplace: true },
    });
    // A simple scaling policy no alarm invokes: a reader of the group that
    // never changes its capacity (a target-tracking one could scale out to 2
    // during a boot and break verify.sh's one-instance checks).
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

  /** The #8049 shape: a fresh role a lifecycle hook publishes through. */
  private hookGroup(vpc: ec2.IVpc): void {
    const queue = new sqs.CfnQueue(this, 'HookQueue', { queueName: HOOK_QUEUE_NAME });
    queue.overrideLogicalId('HookQueue');
    queue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // An inline policy on the role itself (not a separate AWS::IAM::Policy),
    // so the hooks wait on the role's create and nothing else.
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
