import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as dlm from 'aws-cdk-lib/aws-dlm';
import type { Construct } from 'constructs';

/**
 * Minimal DLM lifecycle policy fixture for the AWS::DLM::LifecyclePolicy SDK
 * provider (issue #1040).
 *
 * covers: AWS::DLM::LifecyclePolicy
 * covers: AWS::IAM::Role
 *
 * The policy targets a tag (`cdkd-integ-dlm=true`) that no volume in the
 * account carries, so it never actually creates snapshots — the fixture is
 * free to run.
 *
 * UPDATE phase (CDKD_TEST_UPDATE=true) exercises the in-place update path:
 *   - Description change + State ENABLED -> DISABLED (UpdateLifecyclePolicy)
 *   - Tag value change + tag REMOVAL (TagResource / UntagResource — the #981
 *     regression class)
 *
 * REMOVAL phase (CDKD_TEST_REMOVAL=true, issue #1160 dlm batch): a second,
 * always-DISABLED VOLUME default policy carries every UpdateLifecyclePolicy
 * shorthand field at non-default values (CreateInterval=2, RetainInterval=3,
 * CopyTags=true, ExtendDeletion=true, CrossRegionCopyTargets, Exclusions);
 * the removal redeploy drops them all, and verify.sh asserts AWS RETAINS the
 * live values (2 / 3 / true / true / 1 / true / 1) because CloudFormation keeps
 * a removed shorthand field rather than resetting it (issue #5004).
 * DISABLED means the default policy never actually snapshots any volume.
 * The same redeploy drops the standard policy's Description, which
 * CloudFormation keeps too (issue #5546); verify.sh asserts AWS keeps it and
 * that cdkd's deploy warns about both policies' kept removals.
 *
 * An EVENT_BASED_POLICY naming the same fresh role (issue #7808) proves the
 * create is retried while IAM propagates the role to DLM.
 *
 * go-to-k/cdkd#8474: a DISABLED MultiAvailabilityZone policy (`PolicyClass`,
 * one per region) carries a top-level `CrossRegionCopyConfiguration`; the
 * UPDATE phase raises its copy interval 6 -> 12 hours in place. Neither
 * property has an L1 prop in the pinned aws-cdk-lib, so both are overrides.
 */
export class DlmLifecyclePolicyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';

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
                // The event-based policy (issue #7808) copies shared snapshots.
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
            // An event-based policy manages its own EventBridge rule; without
            // these DLM refuses the create for good, on CloudFormation too (#7808).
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
      // issue #5546: the REMOVAL redeploy drops Description; CloudFormation
      // keeps it, so AWS must still read 'cdkd integ policy updated'.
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
            // issue #5546: the REMOVAL redeploy also changes the count, so
            // the kept Description rides a real UpdateLifecyclePolicy call.
            retainRule: { count: isRemoval ? 2 : 1 },
            // go-to-k/cdkd#8474: DLM reads these back in an unstable order, so
            // phase 1b's zero-drift check proves they compare as a set. The
            // policy targets a tag no volume carries: nothing is copied.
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
            // constant tag used by verify.sh cleanup to find leftover policies
            { key: 'cdkd-integ', value: 'dlm-lifecycle-policy' },
            { key: 'env', value: 'changed' },
          ]
        : [
            { key: 'cdkd-integ', value: 'dlm-lifecycle-policy' },
            { key: 'env', value: 'test' },
            { key: 'dropme', value: 'yes' },
          ],
    });

    // issue #1160 removal-reset coverage: a DISABLED VOLUME default policy
    // carrying every UpdateLifecyclePolicy shorthand field at a non-default
    // value; the CDKD_TEST_REMOVAL=true redeploy drops them all.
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

    // issue #7808 regression arm: an EVENT_BASED_POLICY created in the SAME
    // deploy as the fresh role it names. DLM refuses the create with "The
    // selected IAM role does not have permission to perform one or more of the
    // requested actions" until IAM propagates the role, which cdkd must retry
    // (measured: 4-6 retries, about 8 s). ENABLED is harmless: it reacts only
    // to snapshots shared by a never-used owner id.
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

    // go-to-k/cdkd#8474: DISABLED, and no Multi-AZ volume exists, so it never
    // snapshots or copies anything.
    const multiAzPolicy = new dlm.CfnLifecyclePolicy(this, 'MultiAzPolicy', {
      description: 'cdkd integ multi-az policy',
      executionRoleArn: role.roleArn,
      state: 'DISABLED',
      tags: [{ key: 'cdkd-integ', value: 'dlm-lifecycle-policy' }],
    });
    multiAzPolicy.addPropertyOverride('PolicyClass', 'MULTI_AVAILABILITY_ZONE_POLICY');
    multiAzPolicy.addPropertyOverride('CrossRegionCopyConfiguration', {
      CopyInterval: { Interval: isUpdate ? 12 : 6, IntervalUnit: 'HOURS' },
      // Two destinations: DLM reads them back reordered (#8474), so phase 1b's
      // zero-drift check proves the list compares as a set.
      Destinations: [{ TargetRegion: 'us-west-2' }, { TargetRegion: 'us-east-2' }],
    });

    new cdk.CfnOutput(this, 'PolicyId', { value: policy.ref });
    new cdk.CfnOutput(this, 'PolicyArn', { value: policy.attrArn });
    new cdk.CfnOutput(this, 'DefaultPolicyId', { value: defaultPolicy.ref });
    new cdk.CfnOutput(this, 'EventPolicyId', { value: eventPolicy.ref });
    new cdk.CfnOutput(this, 'MultiAzPolicyId', { value: multiAzPolicy.ref });
  }
}
