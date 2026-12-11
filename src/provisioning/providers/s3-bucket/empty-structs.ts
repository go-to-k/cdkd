/**
 * What an EMPTY (`{}`) `AWS::S3::Bucket` nested struct means, per struct
 * (go-to-k/cdkd#7868).
 *
 * The builders assemble each S3 request member by member, so a struct
 * declared `{}` carries none of the members they read. Where a builder gates
 * the struct on a member being present, the declared `{}` vanishes from the
 * request, and S3 reads the missing struct as "remove this setting". Measured
 * against CloudFormation (go-to-k/cdkd#7683 batch 7), CloudFormation REFUSES
 * several of those templates, while cdkd applied them and exited 0. The worst
 * case is `ObjectLockConfiguration.Rule: {}`, which lifted an object-lock
 * default retention.
 *
 * The population is every object struct of the type's schema with no
 * `required` member. A struct with a required member never reaches a builder
 * empty: `nested-required.ts` refuses it before any call, since
 * `AWS::S3::Bucket` is in `CFN_ENFORCED_TYPES`.
 * `s3-bucket-empty-struct-verdicts-7868.test.ts` derives that population from
 * the schema fixture, requires one row here for each struct, and drives `{}`
 * through `create()` and `update()` for every row. A struct the schema adds
 * later fails that test until it gets a row.
 *
 * The verdict kinds and the refusal are shared with the other types
 * (`../../empty-struct-refusal.ts`). Only `LoggingConfiguration` is `filled`:
 * with no `DestinationBucketName` it logs to the bucket itself
 * (go-to-k/cdkd#7873).
 */

import {
  type EmptyStructPolicy,
  type EmptyStructVerdict,
  declaresNoMember,
  emptyStructRefusal as sharedEmptyStructRefusal,
  isNonObjectStruct,
  refuseEmptyStruct as sharedRefuseEmptyStruct,
} from '../../empty-struct-refusal.js';

export { type EmptyStructVerdict, declaresNoMember, isNonObjectStruct };

/**
 * The go-to-k/cdkd#7868 CloudFormation/cdkd A/B (us-west-2, 2026-12-08): an
 * update from a populated struct to `{}`. CloudFormation also refused `{}` on
 * a CREATE for `ObjectLockConfiguration`, `Rule` and `RedirectRule`, so a
 * refusal fires on both paths.
 */
const A_B = '#7868 A/B';

/**
 * Every object struct of `AWS::S3::Bucket` whose schema definition has no
 * `required` member, by its schema path (`[]` marks a list element). Tuples
 * rather than an object literal: `gen-nested-key-coverage.ts` reads every
 * object-literal key under `s3-bucket/` as a request member, so a CFn path as
 * a key would read as a write.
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

/** A struct of {@link S3_EMPTY_STRUCT_VERDICTS}. */
export type EmptyStruct = (typeof VERDICT_ROWS)[number][0];

/** A struct whose `{}` CloudFormation refuses. */
export type RefusedEmptyStruct = Extract<
  (typeof VERDICT_ROWS)[number],
  readonly [string, { readonly kind: 'refuse' }]
>[0];

// cfn-verdict: empty-struct-s3-bucket (dated in scripts/cfn-verdicts.ts, #8006)
/** Each struct's verdict. */
export const S3_EMPTY_STRUCT_VERDICTS: ReadonlyMap<EmptyStruct, EmptyStructVerdict> = new Map(
  VERDICT_ROWS.map(([struct, verdict]): [EmptyStruct, EmptyStructVerdict] => [struct, verdict])
);

/** How an S3 refusal reads: S3 reads the struct the builder leaves out as a removal. */
const S3_POLICY: EmptyStructPolicy = {
  resourceType: 'AWS::S3::Bucket',
  verdicts: S3_EMPTY_STRUCT_VERDICTS,
  consequence: 'remove the live setting instead',
  replayOutcome: 'leaves the setting unset',
};

/**
 * The template-path refusal of a struct whose verdict is `refuse`, when it
 * is not an object or declares none of its members; `undefined` otherwise.
 * For a caller that reports a refusal rather than throwing it
 * (`versioningOrLoggingRefusal`).
 *
 * @param location the struct's path in the template, list indices filled in
 *   (`ReplicationConfiguration.Rules[0].SourceSelectionCriteria`).
 */
export function emptyStructRefusal(
  struct: RefusedEmptyStruct,
  value: unknown,
  location: string
): string | undefined {
  return sharedEmptyStructRefusal(S3_POLICY, struct, value, location);
}

/**
 * Refuse a struct whose verdict is `refuse` when it is not an object or
 * declares none of its members (`refuseEmptyStruct` in
 * `empty-struct-refusal.ts`): throws on a template path, warns and returns
 * `true` with `onUnusable` (a state replay or `drift --revert`).
 */
export function refuseEmptyStruct(
  struct: RefusedEmptyStruct,
  value: unknown,
  location: string,
  onUnusable?: (message: string) => void
): boolean {
  return sharedRefuseEmptyStruct(S3_POLICY, struct, value, location, onUnusable);
}
