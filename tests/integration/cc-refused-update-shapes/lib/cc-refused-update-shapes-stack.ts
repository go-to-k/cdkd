import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * CDKD_TEST_PHASE: `base` a step policy, `simple` a simple one, `simple-fail` the same switch and a
 * parameter AWS refuses, `query` (diff only) a thing group with a query, `simple-bad-catalog` a
 * catalog function AWS refuses.
 * covers: AWS::Athena::DataCatalog
 * covers: AWS::AutoScaling::ScalingPolicy
 * covers: AWS::IoT::ThingGroup
 * covers: AWS::ResilienceHubV2::System
 * covers: AWS::ResilienceHubV2::Service
 */
export class CcRefusedUpdateShapesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    if (!['base', 'simple', 'simple-fail', 'simple-bad-catalog', 'query'].includes(phase)) {
      throw new Error(`unknown CDKD_TEST_PHASE ${phase}`);
    }
    const simple = phase.startsWith('simple');
    const runId = process.env.CDKD_TEST_RUN_ID ?? 'standalone';

    const template = new ec2.CfnLaunchTemplate(this, 'Template', {
      launchTemplateData: {
        imageId: ec2.MachineImage.latestAmazonLinux2023({
          cpuType: ec2.AmazonLinuxCpuType.ARM_64,
        }).getImage(this).imageId,
        instanceType: 't4g.nano',
      },
    });
    const group = new autoscaling.CfnAutoScalingGroup(this, 'Group', {
      minSize: '0',
      maxSize: '0',
      availabilityZones: [cdk.Fn.select(0, cdk.Fn.getAzs())],
      launchTemplate: {
        launchTemplateId: template.ref,
        version: template.attrLatestVersionNumber,
      },
    });
    const policy = new autoscaling.CfnScalingPolicy(this, 'Policy', {
      autoScalingGroupName: group.ref,
      adjustmentType: 'ChangeInCapacity',
      ...(simple
        ? { policyType: 'SimpleScaling', scalingAdjustment: 1, cooldown: '60' }
        : {
            policyType: 'StepScaling',
            stepAdjustments: [{ metricIntervalLowerBound: 0, scalingAdjustment: 1 }],
          }),
    });

    new cdk.CfnResource(this, 'Things', {
      type: 'AWS::IoT::ThingGroup',
      properties: {
        ThingGroupProperties: { ThingGroupDescription: 'cdkd integ' },
        QueryString: phase === 'query' ? 'attributes.kind:sensor' : undefined,
      },
    });

    // Athena checks only the form of the ARN, so no function exists.
    new cdk.CfnResource(this, 'Catalog', {
      type: 'AWS::Athena::DataCatalog',
      properties: {
        Name: `cdkd_integ_${runId}`,
        Type: 'LAMBDA',
        Parameters: {
          function:
            phase === 'simple-bad-catalog'
              ? 'not-an-arn'
              : cdk.Fn.sub(
                  'arn:${AWS::Partition}:lambda:${AWS::Region}:${AWS::AccountId}:function:cdkd-integ-none'
                ),
        },
      },
    });

    const invoker = new iam.CfnRole(this, 'Invoker', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'resiliencehub.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
    });
    const system = new cdk.CfnResource(this, 'System', {
      type: 'AWS::ResilienceHubV2::System',
      properties: { Name: `cdkd-integ-${runId}` },
    });
    new cdk.CfnResource(this, 'Service', {
      type: 'AWS::ResilienceHubV2::Service',
      properties: {
        Name: `cdkd-integ-${runId}`,
        Regions: [this.region],
        AssociatedSystems: [{ SystemArn: system.ref }],
        PermissionModel: { InvokerRoleName: invoker.ref },
      },
    });

    if (phase === 'simple-fail') {
      const refused = new ssm.CfnParameter(this, 'Refused', {
        type: 'String',
        value: 'no-match',
        allowedPattern: '^match$',
      });
      refused.addDependency(policy);
    }
  }
}
