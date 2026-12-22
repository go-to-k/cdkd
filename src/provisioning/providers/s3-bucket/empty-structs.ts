import {
  type EmptyStructPolicy,
  type EmptyStructVerdict,
  declaresNoMember,
  emptyStructRefusal as sharedEmptyStructRefusal,
  isNonObjectStruct,
  refuseEmptyStruct as sharedRefuseEmptyStruct,
} from '../../empty-struct-refusal.js';

export { type EmptyStructVerdict, declaresNoMember, isNonObjectStruct };

const A_B = '#7868 A/B';

/**
 * Tuples, not an object literal: gen-nested-key-coverage reads object keys under s3-bucket/ as
 * request members.
 */
const VERDICT_ROWS = [
  [
    'AnalyticsConfigurations[].StorageClassAnalysis',
    {
      kind: 'forward',
      evidence: '#7683 batch 7: CFn and cdkd both keep StorageClassAnalysis {}',
    },
  ],
  [
    'BucketEncryption.ServerSideEncryptionConfiguration[]',
    {
      kind: 'forward',
      evidence: `${A_B}: CFn and cdkd both end at the AES256 default`,
    },
  ],
  [
    'BucketEncryption.ServerSideEncryptionConfiguration[].BlockedEncryptionTypes',
    {
      kind: 'refuse',
      members: ['EncryptionType'],
      objectMembers: [],
      evidence: '#7775',
      cfnRefusal: 'it must contain at least one encryption type',
    },
  ],
  [
    'LoggingConfiguration',
    {
      kind: 'filled',
      evidence: `${A_B} and #7873: CFn logs to the bucket itself, prefix "", on create and update`,
    },
  ],
  [
    'LoggingConfiguration.TargetObjectKeyFormat',
    {
      kind: 'refuse',
      members: ['PartitionedPrefix', 'SimplePrefix'],
      objectMembers: ['PartitionedPrefix', 'SimplePrefix'],
      evidence: '#7868 (#7683 batch 7)',
      cfnRefusal: 'its early validation requires SimplePrefix or PartitionedPrefix',
    },
  ],
  [
    'LoggingConfiguration.TargetObjectKeyFormat.PartitionedPrefix',
    {
      kind: 'forward',
      evidence: '#7774: CFn keeps PartitionedPrefix {} and S3 reads it as EventTime',
    },
  ],
  [
    'LoggingConfiguration.TargetObjectKeyFormat.SimplePrefix',
    {
      kind: 'forward',
      evidence: 'the schema gives SimplePrefix no member: {} is its only spelling',
    },
  ],
  [
    'NotificationConfiguration',
    {
      kind: 'forward',
      evidence: `${A_B}: CFn and cdkd both clear every notification`,
    },
  ],
  [
    'ObjectLockConfiguration',
    {
      kind: 'refuse',
      members: ['ObjectLockEnabled', 'Rule'],
      objectMembers: ['Rule'],
      evidence: `${A_B}: cdkd removed the default retention`,
      cfnRefusal: 'S3 answers MalformedXML',
    },
  ],
  [
    'ObjectLockConfiguration.Rule',
    {
      kind: 'refuse',
      members: ['DefaultRetention'],
      objectMembers: ['DefaultRetention'],
      evidence: '#7868 (#7683 batch 7)',
      cfnRefusal: 'S3 answers MalformedXML',
    },
  ],
  [
    'ObjectLockConfiguration.Rule.DefaultRetention',
    {
      kind: 'forward',
      evidence: `${A_B}: CFn and cdkd both refused by S3 (MalformedXML), nothing changed`,
    },
  ],
  [
    'ObjectLockConfiguration.Rule.DefaultRetention.DefaultEventHold',
    {
      kind: 'refuse',
      members: ['Days', 'Years'],
      objectMembers: [],
      evidence: '#7868 (#7683 batch 7)',
      cfnRefusal: 'S3 answers MalformedXML',
    },
  ],
  [
    'OwnershipControls.Rules[]',
    {
      kind: 'forward',
      evidence: '#7683 batch 7: CFn and cdkd both refused by AWS, nothing changed',
    },
  ],
  [
    'PublicAccessBlockConfiguration',
    {
      kind: 'forward',
      evidence: `${A_B}: CFn and cdkd both refused by S3 ("Must specify at least one configuration")`,
    },
  ],
  [
    'ReplicationConfiguration.Rules[].DeleteMarkerReplication',
    {
      kind: 'forward',
      evidence: '#7683 batch 7: CFn and cdkd both refused by S3 (MalformedXML), nothing changed',
    },
  ],
  [
    'ReplicationConfiguration.Rules[].Filter',
    {
      kind: 'forward',
      evidence: '#7683 batch 7: CFn and cdkd both keep Filter {} (replicate every object)',
    },
  ],
  [
    'ReplicationConfiguration.Rules[].Filter.And',
    {
      kind: 'forward',
      evidence: `${A_B}: CFn (handler error) and cdkd (S3 MalformedXML) both refused, nothing changed`,
    },
  ],
  [
    'ReplicationConfiguration.Rules[].SourceSelectionCriteria',
    {
      kind: 'refuse',
      members: ['ReplicaModifications', 'SseKmsEncryptedObjects'],
      objectMembers: ['ReplicaModifications', 'SseKmsEncryptedObjects'],
      evidence: '#7868 (#7683 batch 7)',
      cfnRefusal: 'S3 answers "SourceSelectionCriteria cannot be empty"',
    },
  ],
  [
    'WebsiteConfiguration',
    {
      kind: 'forward',
      evidence: `${A_B}: CFn ("IndexDocument cannot be empty") and cdkd (S3) both refused`,
    },
  ],
  [
    'WebsiteConfiguration.RoutingRules[].RedirectRule',
    {
      kind: 'refuse',
      members: [
        'HostName',
        'HttpRedirectCode',
        'Protocol',
        'ReplaceKeyPrefixWith',
        'ReplaceKeyWith',
      ],
      objectMembers: [],
      evidence: `${A_B}: cdkd applied an empty Redirect`,
      cfnRefusal:
        'its handler requires one of HostName, HttpRedirectCode, Protocol, ReplaceKeyPrefixWith, ReplaceKeyWith',
    },
  ],
  [
    'WebsiteConfiguration.RoutingRules[].RoutingRuleCondition',
    {
      kind: 'forward',
      evidence: `${A_B}: CFn (handler) and cdkd (S3 InvalidRequest) both refused, nothing changed`,
    },
  ],
] as const satisfies ReadonlyArray<readonly [string, EmptyStructVerdict]>;

export type EmptyStruct = (typeof VERDICT_ROWS)[number][0];

export type RefusedEmptyStruct = Extract<
  (typeof VERDICT_ROWS)[number],
  readonly [string, { readonly kind: 'refuse' }]
>[0];

// cfn-verdict: empty-struct-s3-bucket (dated in scripts/cfn-verdicts.ts, #8006)
export const S3_EMPTY_STRUCT_VERDICTS: ReadonlyMap<EmptyStruct, EmptyStructVerdict> = new Map(
  VERDICT_ROWS.map(([struct, verdict]): [EmptyStruct, EmptyStructVerdict] => [struct, verdict])
);

const S3_POLICY: EmptyStructPolicy = {
  resourceType: 'AWS::S3::Bucket',
  verdicts: S3_EMPTY_STRUCT_VERDICTS,
  consequence: 'remove the live setting instead',
  replayOutcome: 'leaves the setting unset',
};

export function emptyStructRefusal(
  struct: RefusedEmptyStruct,
  value: unknown,
  location: string
): string | undefined {
  return sharedEmptyStructRefusal(S3_POLICY, struct, value, location);
}

export function refuseEmptyStruct(
  struct: RefusedEmptyStruct,
  value: unknown,
  location: string,
  onUnusable?: (message: string) => void
): boolean {
  return sharedRefuseEmptyStruct(S3_POLICY, struct, value, location, onUnusable);
}
