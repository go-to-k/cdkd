import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { isTerminationProtectionPropagationError } from '../ec2-termination-protection.js';
import type { EC2Client } from '@aws-sdk/client-ec2';
import { isAmbiguousCcHandlerErrorCode } from '../../deployment/retryable-errors.js';
import { isWaitAbandonedError } from '../wait-abandoned.js';
import { CloudControlOperationFailedError } from './shared.js';
import { SURVIVOR_IDENTITY_ATTRIBUTES } from '../../deployment/recorded-identity-attributes.js';
import { recordedIdentityId } from '../recorded-identity.js';
import { ccSdkHandOffAccepts } from '../final-snapshot.js';
import type { DeleteContext } from '../region-check.js';

/**
 * Resource types whose Cloud-Control-routed DELETE gets a pre-flight
 * IDENTITY confirmation -- proof that the physical id the state record names
 * denotes a resource in the region this destroy is targeting -- before
 * `DeleteResource` is issued (issue #2283).
 *
 * WHY THIS IS A HOOK HERE AND NOT A ROUTING CHANGE
 * ------------------------------------------------
 * The issue offered two shapes and called the routing change "much smaller":
 * stop letting `AWS::S3::Bucket` reach Cloud Control at all, now that
 * `S3BucketProvider` carries its own region guard (issues #2227 / #2245).
 * Reading `provider-registry.ts` settles it the other way, for two reasons:
 *
 *  1. There is no per-type "CC auto-route list" to remove the type FROM. The
 *     route at `provider-registry.ts` step 3-5 is the generic issue #614
 *     SDK-unwired rule: a type WITH an SDK provider goes to Cloud Control
 *     exactly when its template uses a property that provider would silently
 *     DROP. Suppressing it for buckets means `disableCcApiFallback` on
 *     `S3BucketProvider`, which converts those deploys from "provisioned
 *     correctly via CC" into a hard `buildUnroutableSdkUnwiredMessage` throw.
 *     That is a strictly larger behaviour change than this guard, and it
 *     regresses the bug #614 was filed for.
 *
 *  2. It would not even close the hazard. Step 2 of `getProviderFor` is the
 *     STICKY rule: a resource whose state says `provisionedBy: 'cc-api'`
 *     routes to this provider BEFORE the SDK provider is ever consulted, and
 *     `disableCcApiFallback` is not read on that path. The poisoned pre-guard
 *     state record the issue is about is precisely a record that already says
 *     `cc-api`, so it would still arrive here. Only adding the type to
 *     `STICKY_CC_MIGRATION_EXEMPT` would divert it. Since issue #2719 that
 *     table admits two modes, and NEITHER helps here: `'cc-broken'` is for
 *     types Cloud Control cannot manage, and `'sdk-coverage'` diverts a
 *     resource only when its property bags carry no actionable SDK-unwired property --
 *     which is the opposite of this case by construction. Were a type somehow
 *     admitted anyway, the divert would send the SDK-unwired property back
 *     down the dropping path on the next deploy; the property gate is what
 *     prevents it.
 *
 * So the confirmation belongs where the delete is actually issued. The set is
 * a set rather than an `if` because the hazard is not S3-specific in kind: any
 * type whose physical id is globally unique but whose RESOURCE is regional can
 * be named by a state record that denotes something in another region.
 * `AWS::S3::Bucket` is the only instance recorded so far (issue #2283).
 */
export const CC_DELETE_IDENTITY_CHECKED_TYPES: ReadonlySet<string> = new Set(['AWS::S3::Bucket']);

/**
 * Whether a Cloud-Control-routed DELETE of `resourceType` is preceded by the
 * pre-flight identity confirmation described on
 * {@link CC_DELETE_IDENTITY_CHECKED_TYPES}.
 *
 * Exported so the routing decision is assertable in BOTH polarities: the
 * guarded type, and a control type that must keep issuing its `DeleteResource`
 * with no extra probe and no new IAM dependency.
 */
export function requiresCcDeleteIdentityCheck(resourceType: string): boolean {
  return CC_DELETE_IDENTITY_CHECKED_TYPES.has(resourceType);
}

/**
 * `IndeterminateGuard.guard` for the pre-flight identity confirmation above
 * (issue [#2301](https://github.com/go-to-k/cdkd/issues/2301)).
 *
 * Named for the GUARD, not for the type or the API it happens to probe today:
 * the value is persisted into `deployments/*.jsonl` and is therefore a user
 * contract, and the set it fires for is
 * {@link CC_DELETE_IDENTITY_CHECKED_TYPES} — a set that is expected to grow to
 * any type whose physical id is globally unique while its resource is
 * regional. `s3` / `get-bucket-location` in the id would go stale on the first
 * such addition, and a stale id cannot be corrected without breaking readers.
 */
export const CC_DELETE_REGION_IDENTITY_GUARD = 'cc-delete-region-identity';

/**
 * The region a `GetBucketLocation` answer denotes, canonicalized.
 *
 * Two legacy wire shapes, both still returned, which is why this is a function
 * rather than a field read: a bucket in `us-east-1` answers with an EMPTY /
 * null `LocationConstraint` (absent therefore means `us-east-1`, never
 * "unknown" -- folding it to unknown would make the commonest region
 * permanently indeterminate), and `EU` is a legacy alias for `eu-west-1`.
 *
 * THREE copies of this fold exist and neither of the other two is reusable
 * here:
 *
 *  - `providers/s3-bucket/adopt.ts`'s `resolveOwnedBucketRegion` is the SDK route's
 *    guard, reached by a different routing decision, and it additionally
 *    reads `x-amz-bucket-region` off a `CreateBucket` 409 -- a signal that
 *    does not exist on this path, where the probe is a PRE-flight with no
 *    prior error to read. Folding them together would export a create-shaped
 *    API into a delete-only call site.
 *  - `utils/aws-region-resolver.ts:147` holds only the us-east-1 HALF of the
 *    fold, inline (`response.LocationConstraint || 'us-east-1'`, with no `EU`
 *    case at all), and is wrong here twice
 *    over: it is fail-OPEN by contract (it never throws and returns
 *    `fallbackRegion` on a failed probe, which would report this deploy's own
 *    region and let the foreign bucket through), and it passes
 *    `ExpectedBucketOwner`, which is the opposite of what this probe needs --
 *    see {@link CloudControlProvider.confirmDeleteTargetIdentity}. It also
 *    caches, so a second call in one process would skip the probe entirely.
 *
 * Each copy is pinned by unit tests on its own side, for exactly the fold it
 * carries: `s3-bucket-provider-already-owned-region.test.ts:223-224` for the
 * SDK twin's `''` / `null` spellings, `aws-region-resolver.test.ts:66` / `:74`
 * for the resolver's us-east-1 half, and this module's own suite for all three
 * us-east-1 spellings plus both polarities of the `EU` alias.
 */
export function bucketLocationToRegion(constraint: string | null | undefined): string {
  const value = canonicalizeRegion((constraint ?? '').trim());
  if (value === '') return 'us-east-1';
  if (value === 'eu') return 'eu-west-1';
  return value;
}

/**
 * Whether an S3 error means the NAMED BUCKET IS ABSENT, as opposed to the
 * probe being unable to answer.
 *
 * The wire CODE alone, never a message match. Collapsing "absent" into "could
 * not answer" (or the reverse) is the failure mode the issue #2245 review
 * named: a bare 404 from a proxy, `AWS_ENDPOINT_URL`, or an S3-compatible
 * gateway must not be read as a positive statement about a bucket's region.
 */
export function isNoSuchBucketError(error: unknown): boolean {
  return (error as { name?: string } | undefined)?.name === 'NoSuchBucket';
}

/**
 * go-to-k/cdkd#6666: the types in `SURVIVOR_IDENTITY_ATTRIBUTES` whose Cloud
 * Control model does NOT return the AWS-minted id (the registry schema's
 * `readOnlyProperties` lack it), so a Cloud Control-routed record of them
 * never carries the key and no `GetResource` could compare it:
 * `AWS::DynamoDB::Table` (`TableId`; the schema's read-only set is `Arn` /
 * `StreamArn`), and `AWS::IAM::User` / `Group` / `InstanceProfile`
 * (`UserId` / `GroupId` / `InstanceProfileId`; each schema's read-only set is
 * `Arn` alone), and (go-to-k/cdkd#6665) `AWS::Logs::LogGroup`
 * (`LogGroupIdentity`; read-only `Arn`), `AWS::StepFunctions::StateMachine`
 * (`CreationDate`; read-only `Arn` / `Name` / `StateMachineRevisionId`) and
 * `AWS::ECR::Repository` (`CreatedAt`; read-only `Arn` / `RepositoryUri`).
 */
const CC_MODEL_OMITS_IDENTITY: ReadonlySet<string> = new Set([
  'AWS::DynamoDB::Table',
  'AWS::IAM::User',
  'AWS::IAM::Group',
  'AWS::IAM::InstanceProfile',
  'AWS::Logs::LogGroup',
  'AWS::StepFunctions::StateMachine',
  'AWS::ECR::Repository',
]);

/**
 * go-to-k/cdkd#6666: per type, the attribute a Cloud Control-routed delete
 * compares before it is issued. Derived from the shared
 * `SURVIVOR_IDENTITY_ATTRIBUTES` (the SDK deletes and the update carry read
 * the same table), minus {@link CC_MODEL_OMITS_IDENTITY}. Each key is the
 * Cloud Control model's read-only property of the same name, recorded from the
 * create's model because it is an `Fn::GetAtt` attribute of the type, so a
 * record keeps the key whichever route wrote it.
 */
export const CC_DELETE_RECORDED_IDENTITY_ATTRIBUTES: ReadonlyMap<string, string> = new Map(
  Object.entries(SURVIVOR_IDENTITY_ATTRIBUTES).filter(
    ([resourceType]) => !CC_MODEL_OMITS_IDENTITY.has(resourceType)
  )
);

/**
 * The recorded AWS-minted id a Cloud Control-routed delete compares
 * (go-to-k/cdkd#6666), read from the record at delete time: the shared
 * `recordedIdentityId` (one predicate, `isUsableIdentityValue`, for masked,
 * secret-reference and empty values), for a type in
 * {@link CC_DELETE_RECORDED_IDENTITY_ATTRIBUTES} only. `undefined` -- no
 * read, today's by-name delete -- for every other record.
 */
export function recordedCcDeleteIdentity(
  resourceType: string,
  context: DeleteContext | undefined
): { key: string; value: string } | undefined {
  if (!CC_DELETE_RECORDED_IDENTITY_ATTRIBUTES.has(resourceType)) return undefined;
  return recordedIdentityId(resourceType, context);
}

/**
 * The snapshot-capable types whose Cloud Control delete handler takes a final
 * snapshot on every delete, and the SDK provider family
 * {@link deletesThroughSdkProvider} hands them to instead. RDS is read from the
 * handler source (#3993); Neptune was MEASURED by the
 * `cc-final-snapshot-handlers` fixture (#4029), which also measured
 * `AWS::ElastiCache::CacheCluster` leaving none.
 */
export const SDK_DELETE_FAMILIES: ReadonlyMap<string, 'rds' | 'neptune'> = new Map([
  ['AWS::RDS::DBCluster', 'rds'],
  ['AWS::RDS::DBInstance', 'rds'],
  ['AWS::Neptune::DBCluster', 'neptune'],
]);

/**
 * go-to-k/cdkd#7915: the snapshot-capable types handed to their SDK provider
 * ONLY when the delete carries a `finalSnapshotIdentifier`. Their Cloud
 * Control handler takes no snapshot of its own (`AWS::ElastiCache::CacheCluster`,
 * measured by `cc-final-snapshot-handlers`; `AWS::DocDB::DBCluster`, whose
 * bare `DeleteResource` sent `SkipFinalSnapshot: true` in CloudTrail,
 * go-to-k/cdkd#8543), so a `Delete`-policy delete stays
 * on `DeleteResource`; but `DeleteResource` has no final-snapshot parameter,
 * so a `Snapshot`-policy delete goes to the SDK provider, which sends one.
 * Disjoint from {@link SDK_DELETE_FAMILIES}; together they are
 * `CC_ROUTED_SDK_SNAPSHOT_TYPES` (`final-snapshot.ts`), pinned by
 * `cc-routed-final-snapshot-7906.test.ts`.
 */
export const SNAPSHOT_SDK_DELETE_FAMILIES: ReadonlyMap<string, 'elasticache' | 'docdb'> = new Map<
  string,
  'elasticache' | 'docdb'
>([
  ['AWS::ElastiCache::CacheCluster', 'elasticache'],
  ['AWS::DocDB::DBCluster', 'docdb'],
]);

/**
 * go-to-k/cdkd#8543: the types whose `--remove-protection` delete on the Cloud
 * Control route is handed to their SDK provider. Their protection is a flag
 * `DeleteResource` cannot lift and the Cloud Control registry
 * (`cc-protection-properties.ts`) does not flip; the SDK provider owns the flip
 * and its #2204 compensation, and addresses the resource by the identifier
 * Cloud Control records. `remove-protection-cc-handoff-8543.test.ts` binds
 * every `SDK_REMOVE_PROTECTION_TYPES` type to this table or to the branch
 * that already covers it.
 */
export const REMOVE_PROTECTION_SDK_DELETE_FAMILIES: ReadonlyMap<
  string,
  RemoveProtectionSdkDeleteFamily
> = new Map<string, RemoveProtectionSdkDeleteFamily>([
  ['AWS::DocDB::DBCluster', 'docdb'],
  ['AWS::Neptune::DBInstance', 'neptune'],
  ['AWS::Cognito::UserPool', 'cognito'],
  ['AWS::ElasticLoadBalancingV2::LoadBalancer', 'elbv2'],
  // go-to-k/cdkd#8549
  ['AWS::DynamoDB::Table', 'dynamodb-table'],
  ['AWS::DynamoDB::GlobalTable', 'dynamodb-globaltable'],
  ['AWS::Logs::LogGroup', 'logs-loggroup'],
]);

type RemoveProtectionSdkDeleteFamily =
  | 'docdb'
  | 'neptune'
  | 'cognito'
  | 'elbv2'
  | 'dynamodb-table'
  | 'dynamodb-globaltable'
  | 'logs-loggroup';

/** The SDK provider family a Cloud Control-routed delete is handed to. */
export type SdkDeleteFamily = 'rds' | 'elasticache' | RemoveProtectionSdkDeleteFamily;

/**
 * go-to-k/cdkd#8549: every branch of `CloudControlProvider.delete` that hands
 * the delete to an SDK provider, as the types it covers and the delete
 * context it requires. Each branch in `cloud-control/delete.ts` opens through
 * {@link ccDeleteHandsOff}; a branch may add property checks of its own, so
 * {@link ccDeleteMayHandOff} is a superset of the real hand-off. The destroy
 * runner reads it to give a Cloud Control-routed delete its delegate's
 * deadline floor (`getMinResourceTimeoutMs`).
 */
export const CC_DELETE_HAND_OFFS = {
  // #798
  asg: {
    types: new Set(['AWS::AutoScaling::AutoScalingGroup']),
    when: (c: DeleteContext | undefined) => c?.removeProtection === true,
  },
  // #6975
  emr: {
    types: new Set(['AWS::EMR::Cluster']),
    when: (c: DeleteContext | undefined) => c?.removeProtection === true,
  },
  // go-to-k/cdkd#7915, #8543
  'final-snapshot': {
    types: new Set(SNAPSHOT_SDK_DELETE_FAMILIES.keys()),
    when: (c: DeleteContext | undefined) => c?.finalSnapshotIdentifier !== undefined,
  },
  // #3993, #4029, go-to-k/cdkd#7906
  'no-snapshot': {
    types: new Set(SDK_DELETE_FAMILIES.keys()),
    when: (c: DeleteContext | undefined) =>
      c?.deletionPolicy === 'Delete' ||
      c?.skipFinalSnapshot === true ||
      c?.finalSnapshotIdentifier !== undefined,
  },
  // go-to-k/cdkd#8541: any delete that removes the table; the branch's own
  // check (`isStrongGlobalTable`) reads the live table and the record.
  'mrsc-global-table': {
    types: new Set(['AWS::DynamoDB::GlobalTable']),
    when: (c: DeleteContext | undefined) => c?.deletionPolicy !== 'Retain',
  },
  // go-to-k/cdkd#8543, #8549
  'remove-protection': {
    types: new Set(REMOVE_PROTECTION_SDK_DELETE_FAMILIES.keys()),
    when: (c: DeleteContext | undefined) => c?.removeProtection === true,
  },
} as const satisfies Record<
  string,
  { types: ReadonlySet<string>; when: (c: DeleteContext | undefined) => boolean }
>;

export type CcDeleteHandOff = keyof typeof CC_DELETE_HAND_OFFS;

/** Whether `branch` of the Cloud Control delete takes this type under this context. */
export function ccDeleteHandsOff(
  branch: CcDeleteHandOff,
  resourceType: string,
  context: DeleteContext | undefined
): boolean {
  const entry = CC_DELETE_HAND_OFFS[branch];
  return entry.types.has(resourceType) && entry.when(context);
}

/** Whether any {@link CC_DELETE_HAND_OFFS} branch may take this delete. */
export function ccDeleteMayHandOff(
  resourceType: string,
  context: DeleteContext | undefined
): boolean {
  return (Object.keys(CC_DELETE_HAND_OFFS) as CcDeleteHandOff[]).some((branch) =>
    ccDeleteHandsOff(branch, resourceType, context)
  );
}

/**
 * {@link SDK_DELETE_FAMILIES}, then {@link SNAPSHOT_SDK_DELETE_FAMILIES}, then
 * {@link REMOVE_PROTECTION_SDK_DELETE_FAMILIES}.
 */
export function sdkDeleteFamilyOf(resourceType: string): SdkDeleteFamily | undefined {
  return (
    SDK_DELETE_FAMILIES.get(resourceType) ??
    SNAPSHOT_SDK_DELETE_FAMILIES.get(resourceType) ??
    // go-to-k/cdkd#8541: the strong consistency GlobalTable hand-off shares
    // this family, so both reach one cached delegate.
    REMOVE_PROTECTION_SDK_DELETE_FAMILIES.get(resourceType)
  );
}

/**
 * Whether `CloudControlProvider.delete` hands this RDS / Neptune resource to
 * its SDK provider instead of issuing `DeleteResource` (issues #3993, #4029,
 * #7906), under a `Delete` policy, `--skip-final-snapshot` or a final-snapshot
 * identifier. Only the {@link SDK_DELETE_FAMILIES} types: a cache cluster's
 * hand-off (final snapshot only, go-to-k/cdkd#7915) is the
 * {@link SNAPSHOT_SDK_DELETE_FAMILIES} branch of `deleteInIdLogScope`; every
 * family's delegate is {@link sdkDeleteFamilyOf}'s.
 *
 * The RDS registry handlers take a final snapshot whenever the handler
 * request's `snapshotRequested` is null (`BooleanUtils.isNotFalse`), and
 * Cloud Control never sets it; `DeleteResource` has no parameter that does.
 * CloudFormation sends `false` for `DeletionPolicy: Delete`, so the snapshot
 * exists only on the Cloud Control route.
 *
 * An RDS global-cluster member goes too: `RDSProvider` detaches it by the
 * recorded `GlobalClusterIdentifier` first, as the handler does (issue #4029).
 * A cluster stays on Cloud Control, with a warning, when that value is present
 * but NOT a string (an unresolved intrinsic an import recorded): cdkd cannot
 * name the global cluster to detach from. A Neptune cluster stays when it
 * records ANY `GlobalClusterIdentifier`: `NeptuneProvider` has no detach, and
 * the Neptune handler's source is not public.
 */
export function deletesThroughSdkProvider(
  resourceType: string,
  properties: Record<string, unknown> | undefined
): boolean {
  // One rule with the final-snapshot call sites and the rollback preview
  // (go-to-k/cdkd#7906, `ccSdkHandOffAccepts`), restricted to the families
  // handed off under every policy.
  return SDK_DELETE_FAMILIES.has(resourceType) && ccSdkHandOffAccepts(resourceType, properties);
}

/**
 * A Cloud Control-routed `AWS::EC2::Instance` under `--remove-protection`:
 * its region-pinned EC2 client, and whether the pre-flip read saw the guard
 * ON (issue #2204).
 */
export interface ProtectedEc2Instance {
  readonly client: EC2Client;
  readonly observedOn: boolean;
}

/**
 * Whether a failed Cloud Control DELETE attempt may already be deleting the
 * resource (issue #2204), so its `--remove-protection` guard must not be put
 * back:
 *
 *  - an abandoned wait;
 *  - a handler FAILED whose code leaves open that the service acted
 *    (`isAmbiguousCcHandlerErrorCode`) — except an EC2 instance's
 *    termination-protection refusal, which is a refusal whatever code the
 *    handler files it under and is exactly what the instance's compensation
 *    exists for;
 *  - a CONFLICT (`ResourceConflictException`, or a handler `ResourceConflict`)
 *    when an EARLIER attempt of the same record already may have been
 *    deleting (`priorMayBeDeleting`). A handler `ResourceConflict`, or a
 *    synchronous conflict after an ABANDONED earlier attempt, is most likely
 *    that delete still running. A synchronous conflict after an earlier
 *    attempt that FAILED ambiguously cannot be that request, which had ended;
 *    it is more likely this run's own flip-off patch still in progress (one
 *    counted as landed after its wait was abandoned), and standing down there
 *    is the cautious side: a re-enable would conflict with the same patch.
 *    On a first attempt a conflict stays a refusal.
 *
 * Standing down on a TERMINAL failure is never silent:
 * `CloudControlProvider.delete` warns, naming the check and restore commands.
 * A retryable failure on the destroy loop's last attempt is terminal too
 * (`runDeleteAttempt`, issue #4318), so it gets the same line.
 */
export function ccDeleteMayHaveActed(
  error: unknown,
  isProtectedEc2Instance: boolean,
  priorMayBeDeleting: boolean
): boolean {
  if (isWaitAbandonedError(error)) return true;
  if (priorMayBeDeleting && isCcConflict(error)) return true;
  if (!(error instanceof CloudControlOperationFailedError) || error.ccOperation !== 'DELETE') {
    return false;
  }
  if (!isAmbiguousCcHandlerErrorCode(error.ccErrorCode)) return false;
  return !(isProtectedEc2Instance && isTerminationProtectionPropagationError(error.message));
}

/** A Cloud Control conflict, synchronous or handler-reported. */
export function isCcConflict(error: unknown): boolean {
  if (error instanceof CloudControlOperationFailedError) {
    return error.ccErrorCode === 'ResourceConflict';
  }
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'ResourceConflictException'
  );
}
