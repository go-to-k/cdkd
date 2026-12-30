import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as dlm from 'aws-cdk-lib/aws-dlm';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * covers: AWS::DLM::LifecyclePolicy
 * covers: AWS::IAM::Role
 */
export class DlmLifecyclePolicyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';
    const isRollback = process.env.CDKD_TEST_ROLLBACK === 'true';

    const role = new iam.Role(this, 'DlmRole', {
      roleName: 'cdkd-integ-dlm-role',
      assumedBy: new iam.ServicePrincipal('dlm.amazonaws.com'),
      inlinePolicies: {
        dlm: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: [
                'ec2:CreateSnapshot',
                'ec2:CreateSnapshots',
                'ec2:DeleteSnapshot',
                'ec2:DescribeInstances',
                'ec2:DescribeVolumes',
                'ec2:DescribeSnapshots',
                'ec2:CopySnapshot',
                'ec2:DescribeSnapshotAttribute',
                'ec2:ModifySnapshotAttribute',
              ],
              resources: ['*'],
            }),
            new iam.PolicyStatement({
              actions: ['ec2:CreateTags'],
              resources: ['arn:aws:ec2:*::snapshot/*'],
            }),
            // An event-based policy manages its own EventBridge rule; without these DLM refuses
            // the create.
            new iam.PolicyStatement({
              actions: [
                'events:PutRule',
                'events:DeleteRule',
                'events:DescribeRule',
                'events:EnableRule',
                'events:DisableRule',
                'events:ListTargetsByRule',
                'events:PutTargets',
                'events:RemoveTargets',
              ],
              resources: ['arn:aws:events:*:*:rule/AwsDataLifecycleRule.managed-cwe.*'],
            }),
          ],
        }),
      },
    });

    const policy = new dlm.CfnLifecyclePolicy(this, 'Policy', {
      ...(isRemoval
        ? {}
        : { description: isUpdate ? 'cdkd integ policy updated' : 'cdkd integ policy baseline' }),
      executionRoleArn: role.roleArn,
      state: isUpdate ? 'DISABLED' : 'ENABLED',
      policyDetails: {
        policyType: 'EBS_SNAPSHOT_MANAGEMENT',
        resourceTypes: ['VOLUME'],
        targetTags: [{ key: 'cdkd-integ-dlm', value: 'true' }],
        schedules: [
          {
            name: 'Daily',
            createRule: { interval: 24, intervalUnit: 'HOURS', times: ['09:00'] },
            // The count also changes on removal so that a real UpdateLifecyclePolicy call is made.
            retainRule: { count: isRemoval ? 2 : 1 },
            // DLM reads these back in unstable order; two entries make the zero-drift check prove
            // set comparison.
            crossRegionCopyRules: [
              {
                targetRegion: 'us-west-2',
                encrypted: false,
                retainRule: { interval: 1, intervalUnit: 'DAYS' },
              },
              {
                targetRegion: 'us-east-2',
                encrypted: false,
                retainRule: { interval: 1, intervalUnit: 'DAYS' },
              },
            ],
          },
        ],
      },
      tags: isUpdate
        ? [
            // verify.sh cleanup finds leftover policies by this constant tag.
            { key: 'cdkd-integ', value: 'dlm-lifecycle-policy' },
            { key: 'env', value: 'changed' },
          ]
        : [
            { key: 'cdkd-integ', value: 'dlm-lifecycle-policy' },
            { key: 'env', value: 'test' },
            { key: 'dropme', value: 'yes' },
          ],
    });

    const defaultPolicy = new dlm.CfnLifecyclePolicy(this, 'DefaultPolicy', {
      description: 'cdkd integ default policy',
      executionRoleArn: role.roleArn,
      state: 'DISABLED',
      defaultPolicy: 'VOLUME',
      ...(isRemoval
        ? {}
        : {
            createInterval: 2,
            retainInterval: 3,
            copyTags: true,
            extendDeletion: true,
            crossRegionCopyTargets: [{ targetRegion: 'us-west-2' }],
            exclusions: {
              excludeBootVolumes: true,
              excludeTags: [{ key: 'cdkd-integ-exclude', value: 'yes' }],
            },
          }),
      tags: [{ key: 'cdkd-integ', value: 'dlm-lifecycle-policy' }],
    });

    // Must be created in the same deploy as its fresh role, to prove cdkd retries while IAM
    // propagates it.
    const eventPolicy = new dlm.CfnLifecyclePolicy(this, 'EventPolicy', {
      description: 'cdkd integ event policy',
      executionRoleArn: role.roleArn,
      state: 'ENABLED',
      policyDetails: {
        policyType: 'EVENT_BASED_POLICY',
        eventSource: {
          type: 'MANAGED_CWE',
          parameters: {
            eventType: 'shareSnapshot',
            snapshotOwner: ['123456789012'],
            descriptionRegex: '^.*$',
          },
        },
        actions: [
          {
            name: 'CopyShared',
            crossRegionCopy: [
              {
                target: 'us-west-2',
                encryptionConfiguration: { encrypted: false },
                retainRule: { interval: 2, intervalUnit: 'DAYS' },
              },
            ],
          },
        ],
      },
      tags: [{ key: 'cdkd-integ', value: 'dlm-lifecycle-policy' }],
    });

    const multiAzPolicy = new dlm.CfnLifecyclePolicy(this, 'MultiAzPolicy', {
      description: 'cdkd integ multi-az policy',
      executionRoleArn: role.roleArn,
      state: 'DISABLED',
      tags: [{ key: 'cdkd-integ', value: 'dlm-lifecycle-policy' }],
    });
    multiAzPolicy.addPropertyOverride('PolicyClass', 'MULTI_AVAILABILITY_ZONE_POLICY');
    multiAzPolicy.addPropertyOverride('CrossRegionCopyConfiguration', {
      CopyInterval: { Interval: isUpdate ? 12 : 6, IntervalUnit: 'HOURS' },
      // Two destinations on purpose: DLM reads them back reordered, so zero drift proves set
      // comparison.
      Destinations: [{ TargetRegion: 'us-west-2' }, { TargetRegion: 'us-east-2' }],
    });

    // DLM chooses the start time of `Picked` again on every update that leaves it out.
    const pickedPolicy = new dlm.CfnLifecyclePolicy(this, 'PickedPolicy', {
      description: isUpdate ? 'cdkd integ picked updated' : 'cdkd integ picked baseline',
      executionRoleArn: role.roleArn,
      state: 'DISABLED',
      policyDetails: {
        policyType: 'EBS_SNAPSHOT_MANAGEMENT',
        resourceTypes: ['VOLUME'],
        targetTags: [{ key: 'cdkd-integ-dlm', value: 'picked' }],
        schedules: [
          {
            name: 'Picked',
            createRule: {
              interval: 12,
              intervalUnit: 'HOURS',
              ...(isRollback && { times: ['03:33'] }),
            },
            retainRule: { count: isRemoval ? 2 : 1 },
          },
          {
            name: 'Fixed',
            createRule: { interval: 24, intervalUnit: 'HOURS', times: ['09:00'] },
            retainRule: { count: 1 },
          },
        ],
      },
      tags: [{ key: 'cdkd-integ', value: 'dlm-lifecycle-policy' }],
    });

    // allow-mode-gated-drop: failure-injection queue that never succeeds at CREATE; every other step correctly omits it.
    if (isRollback) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${cdk.Stack.of(this).stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.addDependency(pickedPolicy);
    }

    new cdk.CfnOutput(this, 'PickedPolicyId', { value: pickedPolicy.ref });
    new cdk.CfnOutput(this, 'PolicyId', { value: policy.ref });
    new cdk.CfnOutput(this, 'PolicyArn', { value: policy.attrArn });
    new cdk.CfnOutput(this, 'DefaultPolicyId', { value: defaultPolicy.ref });
    new cdk.CfnOutput(this, 'EventPolicyId', { value: eventPolicy.ref });
    new cdk.CfnOutput(this, 'MultiAzPolicyId', { value: multiAzPolicy.ref });
  }
}
