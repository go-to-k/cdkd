import { describe, expect, it } from 'vite-plus/test';
import { emrClusterInstancesReplaced } from '../../../src/analyzer/replacement-rules.js';
import { standaloneInlinePolicyOf } from '../../../src/deployment/inline-policy-claims/names.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import { INLINE_PARENT_RULES } from '../../../src/provisioning/inline-parent-holders.js';
import { SIBLING_WRITE_PAIRS } from '../../../src/provisioning/sibling-owned-members.js';

/**
 * go-to-k/cdkd#8920: what happens to the AWS object when a child resource moves into its parent's
 * property in one deploy, the child's delete running after the parent's update. The population is
 * every reviewed pair in which the child writes a setting of the parent (`SIBLING_WRITE_PAIRS`; the
 * `none` pairs write nothing there, so their delete removes nothing of the parent's). A new pair
 * fails here until it has a verdict.
 */
type Verdict =
  | { readonly kind: 'holder-check' }
  | { readonly kind: 'replaced-parent' }
  | { readonly kind: 'same-as-cloudformation' | 'other-check' | 'safe'; readonly why: string };

const holderCheck: Verdict = { kind: 'holder-check' };
const replacedParent: Verdict = { kind: 'replaced-parent' };
const cfn = (why: string): Verdict => ({ kind: 'same-as-cloudformation', why });
const other = (why: string): Verdict => ({ kind: 'other-check', why });
const safe = (why: string): Verdict => ({ kind: 'safe', why });

const MEASURED = 'measured in #8920: CloudFormation loses the object too';
const INLINE_POLICY = other('the inline-policy claim hands the document to the principal that wrote it');
const GROUP_RULE = other('a security group rule the group holds inline is left by its own holder check');
const POLICY_DELETED = safe('the delete removes the managed policy itself, which the parent cannot declare again');
const PRINCIPAL_DELETED = safe('the delete removes the principal, which the policy cannot attach to any more');
const CLUSTER_DELETED = safe('the delete removes the cluster itself, not a setting of the global cluster');

const VERDICTS: Readonly<Record<string, Verdict>> = {
  'AWS::SNS::Subscription -> AWS::SNS::Topic Subscription': holderCheck,
  'AWS::EC2::EIPAssociation -> AWS::EC2::EIP InstanceId': holderCheck,
  'AWS::EC2::SubnetCidrBlock -> AWS::EC2::Subnet Ipv6CidrBlock': holderCheck,
  'AWS::EC2::VolumeAttachment -> AWS::EC2::Instance Volumes': holderCheck,
  'AWS::EC2::VolumeAttachment -> AWS::EC2::Instance BlockDeviceMappings': safe(
    'a block device mapping creates its volume and cannot name an existing one'
  ),
  'AWS::EC2::NetworkInterfaceAttachment -> AWS::EC2::Instance NetworkInterfaces': replacedParent,
  'AWS::EC2::VPCEncryptionControl -> AWS::EC2::VPC VpcEncryptionControl': replacedParent,
  'AWS::EMR::InstanceGroupConfig -> AWS::EMR::Cluster Instances.TaskInstanceGroups': replacedParent,
  'AWS::EMR::InstanceFleetConfig -> AWS::EMR::Cluster Instances.TaskInstanceFleets': replacedParent,
  'AWS::ECS::ClusterCapacityProviderAssociations -> AWS::ECS::Cluster CapacityProviders': cfn(MEASURED),
  'AWS::ECS::ClusterCapacityProviderAssociations -> AWS::ECS::Cluster DefaultCapacityProviderStrategy': cfn(MEASURED),
  'AWS::AutoScaling::LifecycleHook -> AWS::AutoScaling::AutoScalingGroup LifecycleHookSpecificationList': cfn(MEASURED),
  'AWS::IAM::UserToGroupAddition -> AWS::IAM::User Groups': cfn(MEASURED),
  'AWS::Events::EventBusPolicy -> AWS::Events::EventBus Policy': cfn(MEASURED),
  'Custom::S3BucketNotifications -> AWS::S3::Bucket NotificationConfiguration': cfn(
    'the custom resource handler receives the same Delete event after the same bucket update'
  ),
  'AWS::AccessAnalyzer::ArchiveRule -> AWS::AccessAnalyzer::Analyzer ArchiveRules': cfn(
    "both types run CloudFormation's own handlers, in CloudFormation's order"
  ),
  'AWS::Route53::QueryLoggingConfig -> AWS::Route53::HostedZone QueryLoggingConfig': safe(
    "the zone's update deletes the old configuration and creates one with a new id, so the delete by the old id finds nothing"
  ),
  'AWS::EC2::SecurityGroupIngress -> AWS::EC2::SecurityGroup SecurityGroupIngress': GROUP_RULE,
  'AWS::EC2::SecurityGroupEgress -> AWS::EC2::SecurityGroup SecurityGroupEgress': other('tracked by #8916'),
  ...Object.fromEntries(
    ['Role', 'User', 'Group'].flatMap((kind) => [
      [`AWS::IAM::Policy -> AWS::IAM::${kind} Policies`, INLINE_POLICY],
      [`AWS::IAM::${kind}Policy -> AWS::IAM::${kind} Policies`, INLINE_POLICY],
      [`AWS::IAM::ManagedPolicy -> AWS::IAM::${kind} ManagedPolicyArns`, POLICY_DELETED],
      [`AWS::IAM::Role / User / Group -> AWS::IAM::ManagedPolicy ${kind}s`, PRINCIPAL_DELETED],
    ])
  ),
  ...Object.fromEntries(
    ['RDS', 'DocDB', 'Neptune'].map((service) => [
      `AWS::${service}::DBCluster -> AWS::${service}::GlobalCluster SourceDBClusterIdentifier`,
      CLUSTER_DELETED,
    ])
  ),
};

/** Types whose object is a scaler of the parent's number: deleting it leaves the number. */
const SCALERS: readonly string[] = [
  'AWS::ApplicationAutoScaling::ScalableTarget',
  'AWS::AutoScaling::ScalingPolicy',
  'AWS::AutoScaling::ScheduledAction',
  'AWS::ECS::CapacityProvider',
];
const SCALER = safe("deleting the scaler does not write the parent's number");

const pairs = SIBLING_WRITE_PAIRS.filter((pair) => pair.verdict !== 'none').map((pair) => ({
  ...pair,
  id: `${pair.child} -> ${pair.parent} ${pair.key}`,
}));
const verdictOf = (pair: { id: string; child: string }): Verdict | undefined =>
  SCALERS.includes(pair.child.split(' ')[0]!) ? SCALER : VERDICTS[pair.id];

describe('a child moved into its parent property (#8920)', () => {
  it('every pair whose child writes the parent has a verdict, and no verdict is stale', () => {
    expect(pairs.length).toBeGreaterThan(40);
    expect(pairs.filter((pair) => verdictOf(pair) === undefined).map((pair) => pair.id)).toEqual([]);
    const ids = new Set(pairs.map((pair) => pair.id));
    expect(Object.keys(VERDICTS).filter((id) => !ids.has(id))).toEqual([]);
  });

  it('the holder-check verdicts are exactly the rules', () => {
    const checked = pairs.filter((pair) => verdictOf(pair)?.kind === 'holder-check');
    expect(checked.map((pair) => pair.id).sort()).toEqual(
      Object.entries(INLINE_PARENT_RULES)
        .map(([child, rule]) => `${child} -> ${rule.parent} ${rule.key}`)
        .sort()
    );
  });

  it.each(pairs.filter((pair) => verdictOf(pair)?.kind === 'replaced-parent').map((p) => [p.id, p] as const))(
    '%s: declaring the property replaces the parent',
    (_id, pair) => {
      if (pair.parent === 'AWS::EMR::Cluster') {
        const member = pair.key.split('.')[1]!;
        expect(emrClusterInstancesReplaced({}, { [member]: [{ Name: 'task' }] })).toBe(true);
        return;
      }
      expect(CREATE_ONLY_PATHS_SNAPSHOT.get(pair.parent)?.map((path) => path.join('.'))).toContain(pair.key);
    }
  );

  it('the standalone inline policy types are the ones the inline-policy claim covers', () => {
    for (const kind of ['Role', 'User', 'Group']) {
      expect(standaloneInlinePolicyOf(`AWS::IAM::${kind}Policy`, {})).toBeDefined();
    }
  });
});
