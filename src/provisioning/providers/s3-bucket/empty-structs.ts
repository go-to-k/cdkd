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
 * - `refuse`: CloudFormation refuses the template. cdkd refuses it before any
 *   AWS call, on create and on a template-path update. On a state replay
 *   (`replayingState`) or `drift --revert` (`desiredFromAwsReadback`) it warns
 *   and sends what a pre-fix binary sent, because a record that binary wrote
 *   must stay restorable (`.claude/rules/provider-replay-and-refusals.md`).
 *   That request is the one that produced the record's live state, so the
 *   record stays an accurate description of it.
 * - `forward`: the struct is sent as an empty struct, so S3 gives it the same
 *   meaning it gives CloudFormation's request.
 * - `clear`: the builder sends the request that removes the setting. Only
 *   `LoggingConfiguration` has it, and CloudFormation does NOT end there: it
 *   logs to the bucket itself. That divergence is go-to-k/cdkd#7873, and the
 *   row pins today's request until that fix changes it.
 */

import { NESTED_REQUIRED } from '../../nested-required.generated.js';

/**
 * The go-to-k/cdkd#7868 CloudFormation/cdkd A/B (us-west-2, 2026-12-08): an
 * update from a populated struct to `{}`. CloudFormation also refused `{}` on
 * a CREATE for `ObjectLockConfiguration`, `Rule` and `RedirectRule`, so a
 * refusal fires on both paths.
 */
const A_B = '#7868 A/B';

/** One struct's verdict. `evidence` cites the CloudFormation measurement. */
export type EmptyStructVerdict =
  | {
      readonly kind: 'refuse';
      /** Every member the schema gives the struct. */
      readonly members: readonly string[];
      /** The members the schema types as objects. */
      readonly objectMembers: readonly string[];
      readonly evidence: string;
      readonly cfnRefusal: string;
    }
  | { readonly kind: 'forward'; readonly evidence: string }
  | { readonly kind: 'clear'; readonly evidence: string };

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
      kind: 'clear',
      // A DIVERGENCE kept pinned until #7873: CFn logs to the bucket itself.
      evidence: `${A_B}: CFn logs to the bucket itself, cdkd turns logging off (#7873)`,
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

/** Each struct's verdict. */
export const S3_EMPTY_STRUCT_VERDICTS: ReadonlyMap<EmptyStruct, EmptyStructVerdict> = new Map(
  VERDICT_ROWS.map(([struct, verdict]): [EmptyStruct, EmptyStructVerdict] => [struct, verdict])
);

/** A refused struct's CloudFormation refusal, for the message. */
function refusedVerdict(
  struct: RefusedEmptyStruct
): Extract<EmptyStructVerdict, { kind: 'refuse' }> {
  const verdict = S3_EMPTY_STRUCT_VERDICTS.get(struct);
  if (verdict?.kind !== 'refuse') throw new Error(`${struct} has no refuse verdict`);
  return verdict;
}

/**
 * A plain object declaring none of `members` with a value: `{}`, but also a
 * struct holding only an unknown key (a typo in an `addPropertyOverride`) or
 * a `null` member. The builders read only the schema's members, so each of
 * those reaches S3 as the empty struct; CloudFormation refuses all of them
 * (the schema allows no other property). A member the schema types as an
 * object but given a non-object is refused on its own
 * ({@link emptyStructRefusal}).
 */
export function declaresNoMember(value: unknown, members: readonly string[]): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const struct = value as Record<string, unknown>;
  return members.every((member) => struct[member] == null);
}

/**
 * The first object member of `struct` that is a plain object but leaves one
 * of its schema-required members unset (absent or `null`), with that member.
 */
function missingRequiredMember(
  struct: RefusedEmptyStruct,
  value: Record<string, unknown> | null | undefined
): { member: string; required: string } | undefined {
  const required = NESTED_REQUIRED.get('AWS::S3::Bucket');
  for (const member of refusedVerdict(struct).objectMembers) {
    const declared = value?.[member];
    if (declared == null || isNonObjectStruct(declared)) continue;
    const needs = required?.get(`${struct.replaceAll('[]', '')}.${member}`) ?? [];
    const unset = needs.find((name) => (declared as Record<string, unknown>)[name] == null);
    if (unset !== undefined) return { member, required: unset };
  }
  return undefined;
}

/**
 * A present value that is not a plain object (`[]`, `'x'`, `true`, `0`).
 * The builders index it to `undefined` on every member, so it reaches S3 as
 * the empty struct, or is left out; CloudFormation refuses it by schema.
 */
export function isNonObjectStruct(value: unknown): boolean {
  return value != null && (typeof value !== 'object' || Array.isArray(value));
}

const shapeOf = (value: unknown): string =>
  Array.isArray(value) ? 'an array' : `a ${typeof value}`;

/**
 * The template-path refusal of a struct whose verdict is `refuse`, when it
 * is not an object ({@link isNonObjectStruct}) or declares none of its
 * members ({@link declaresNoMember}); `undefined` otherwise. For a caller
 * that reports a refusal rather than throwing it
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
  const verdict = refusedVerdict(struct);
  const verdictMembers = verdict.objectMembers;
  // An object member given a non-object is indexed to `undefined` by the
  // builder even beside a valid sibling, so S3 resets that member.
  const badMember = isNonObjectStruct(value)
    ? undefined
    : verdictMembers.find((member) =>
        isNonObjectStruct((value as Record<string, unknown> | null | undefined)?.[member])
      );
  // An object member missing one of ITS required members (`{}`,
  // `{Status: null}`) is skipped by the builder the same way. On the template
  // path `nested-required.ts` refuses an ABSENT key first, but it counts a
  // `null` value as present, and a replay never runs it.
  const unusable = isNonObjectStruct(value)
    ? undefined
    : missingRequiredMember(struct, value as Record<string, unknown> | null | undefined);
  const [where, problem] = isNonObjectStruct(value)
    ? [location, `is not an object (got ${shapeOf(value)})`]
    : unusable !== undefined
      ? [`${location}.${unusable.member}`, `has no ${unusable.required}`]
      : badMember !== undefined
        ? [
            `${location}.${badMember}`,
            `is not an object (got ${shapeOf((value as Record<string, unknown>)[badMember])})`,
          ]
        : declaresNoMember(value, verdict.members)
          ? [location, `is empty: it declares none of ${verdict.members.join(', ')}`]
          : [location, undefined];
  if (problem === undefined) return undefined;
  return (
    `${where} ${problem}. ` +
    `CloudFormation refuses this template (${verdict.cfnRefusal}), and sending it would ` +
    `remove the live setting instead; declare a member of the struct, or remove the struct`
  );
}

/**
 * Refuse a struct whose verdict is `refuse` when it is not an object or
 * declares none of its members ({@link emptyStructRefusal}).
 *
 * - A member declared: returns `false` and the builder goes on as before.
 * - None, with no `onUnusable` (a template-path create, or `update()`'s
 *   no-write probe): throws a plain `Error`, which `create()` / `update()`
 *   wrap with the logical id before any AWS call.
 * - None, with `onUnusable` (a state replay or `drift --revert`): warns and
 *   returns `true`; the builder then sends what a pre-fix binary sent.
 */
export function refuseEmptyStruct(
  struct: RefusedEmptyStruct,
  value: unknown,
  location: string,
  onUnusable?: (message: string) => void
): boolean {
  const refusal = emptyStructRefusal(struct, value, location);
  if (refusal === undefined) return false;
  if (!onUnusable) throw new Error(refusal);
  onUnusable(
    `${location} is empty or not an object, which CloudFormation refuses in a template. ` +
      `Sending what the state record was deployed with, which leaves the setting unset`
  );
  return true;
}
