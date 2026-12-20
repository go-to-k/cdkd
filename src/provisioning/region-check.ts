import { ProvisioningError } from '../utils/error-handler.js';
import type { SecretPrincipalRetryMemo } from './secret-principal-resolution.js';
import type { InlinePolicyClaimed, SecretMaskingContext } from '../types/resource.js';
import type {
  NoEchoDeleteValues,
  TemplateNoEchoReresolver,
} from '../deployment/noecho-delete-reresolution.js';

/**
 * Context passed to provider delete operations.
 *
 * The create-side sibling, `CreateContext`, deliberately does NOT live here:
 * `DeleteContext` belongs in this module because its `expectedRegion` feeds
 * {@link assertRegionMatch} below, whereas `CreateContext` has nothing to do
 * with region checking. It is defined in `src/types/resource.ts` next to the
 * `ResourceProvider` interface that consumes it.
 *
 * `expectedRegion` is the region that the resource is expected to live in,
 * sourced from the stack state (`StackState.region`). When set, providers
 * use it to verify that a `NotFound` error from the AWS client is genuinely
 * "the resource is gone", and not a silent miss caused by the client
 * pointing at a different region than where the resource actually lives.
 *
 * `maskSecrets` (inherited from {@link SecretMaskingContext}, issue
 * [#2007](https://github.com/go-to-k/cdkd/issues/2007)) is set by every cdkd
 * delete site: over the bag the deploy resolved (replacement
 * deletes), over the op's and the failed deploy's (rollback replay deletes),
 * or over the printing bag of the record's secret-derived names (`cdkd
 * destroy`, and a deploy's delete of a resource the template dropped).
 */
export interface DeleteContext extends SecretMaskingContext {
  /**
   * Region recorded in the stack state when the resource was created.
   * Optional: when omitted (or set to undefined), providers preserve their
   * existing idempotent behavior — i.e., NotFound is treated as success
   * without verification. The explicit `undefined` is permitted so callers
   * can spread `state.region` (which is itself `string | undefined`)
   * directly without first narrowing.
   */
  expectedRegion?: string | undefined;

  /**
   * If true, providers MUST flip per-resource deletion protection off
   * in-place before issuing the actual delete API call. Set by `cdkd
   * destroy --remove-protection` / `cdkd state destroy --remove-protection`.
   *
   * Providers handle the in-place flip-off only for protection-bearing
   * resource types (e.g. `AWS::Logs::LogGroup` `DeletionProtectionEnabled`,
   * `AWS::RDS::DBInstance` / `DBCluster` `DeletionProtection`,
   * `AWS::DocDB::DBCluster` `DeletionProtection` (DocDB DBInstance has
   * no protection field), `AWS::Neptune::DBCluster` /
   * `AWS::Neptune::DBInstance` `DeletionProtection`,
   * `AWS::DynamoDB::Table` `DeletionProtectionEnabled`,
   * `AWS::EC2::Instance` `DisableApiTermination`,
   * `AWS::ElasticLoadBalancingV2::LoadBalancer`
   * `deletion_protection.enabled` attribute). Resource types that do not
   * have a corresponding protection field treat this flag as a no-op —
   * the existing delete logic runs unchanged.
   *
   * The flip-off call is idempotent: it is always issued when this flag
   * is set (and protection is supported on the type), regardless of
   * whether the resource actually has protection enabled. AWS APIs
   * accept the no-op (already-disabled) case without error; "not found"
   * / similar errors during the flip-off are logged at debug and the
   * delete proceeds.
   *
   * When `false` (the default), providers behave exactly as before —
   * deletion protection blocks the destroy with whatever error AWS
   * returns (`OperationNotPermitted` / `InvalidParameterCombination` /
   * etc.) so the user must opt into the bypass explicitly.
   *
   * Note: prior to this flag, the RDS DBInstance / DBCluster providers
   * unconditionally issued a `ModifyDB{Instance,Cluster}` to clear
   * `DeletionProtection: false` before every destroy. That implicit
   * behavior is now gated on `removeProtection === true` to match the
   * other provider types — destroying an RDS resource whose deletion
   * protection was set externally (console, AWS CLI) without
   * `--remove-protection` will surface AWS's `InvalidParameterCombination`
   * error rather than silently succeed.
   */
  removeProtection?: boolean;

  /**
   * If true, the caller carries explicit user consent to destroy the DATA a
   * resource still contains (issue #1340). Set ONLY by the deploy engine's
   * replacement / recreate delete paths when `--force-stateful-recreation`
   * was passed — the flag whose documented meaning is "I accept a
   * data-losing recreation of a stateful resource".
   *
   * Providers that gate data-destroying force-cleanup consult it as one of
   * their accepted intent signals:
   *   - `AWS::S3::Bucket`: allows emptying a non-empty bucket (all object
   *     versions + delete markers) before `DeleteBucket`.
   *   - `AWS::ECR::Repository`: allows `DeleteRepository(force: true)` on a
   *     repository that still contains images.
   *
   * Plain `cdkd destroy` / `cdkd state destroy` never set it — there the
   * template-borne intent signals (CDK's `aws-cdk:auto-delete-objects` /
   * `aws-cdk:auto-delete-images` tags, `EmptyOnDelete: true`) are the only
   * accepted opt-ins, and without one the provider surfaces AWS's
   * not-empty error exactly like CloudFormation's DELETE_FAILED. This is
   * the same implicit-force -> explicit-opt-in migration `removeProtection`
   * went through (see its note above).
   */
  forceDataDelete?: boolean;

  /**
   * go-to-k/cdkd#8232: set by the failed-CREATE remnant cleanup, whose own
   * sweep (`remnant-companions.ts`) removes what the service created for the
   * remnant AFTER this delete. The Cloud Control provider then reports no
   * survivors for a type that sweep covers (`delete-companions.ts`).
   */
  remnantOfFailedCreate?: boolean;

  /**
   * go-to-k/cdkd#4156: the delete twin of `UpdateContext.inlinePolicyClaimed`,
   * set by the deploy's DELETE phase for an `AWS::IAM::Policy` (which runs
   * after every create and update), and by a rollback delete of one (a
   * created copy, or the new copy of a reversed rename or re-adopted
   * replacement), answering from the rollback's own completed reverts
   * (go-to-k/cdkd#4225). A rollback also hands it to a role / group / user
   * delete, whose provider does not read it. go-to-k/cdkd#4821: also set for
   * an `AWS::IAM::RolePolicy` / `GroupPolicy` / `UserPolicy` delete (a DELETE
   * row, a deploy replacement's delete of the old copy, a rollback delete),
   * which the Cloud Control provider skips when another completed writer
   * claims its name on its principal.
   * Absent on `cdkd destroy` and on every other deploy replacement's or
   * fallback's delete of the old copy.
   */
  inlinePolicyClaimed?: InlinePolicyClaimed | undefined;

  /**
   * When set, the resource's `DeletionPolicy` is `Snapshot` (issue #1352) and
   * the provider MUST create a final snapshot under this identifier as part
   * of the delete — for the `ATOMIC_FINAL_SNAPSHOT_TYPES` (see
   * `src/provisioning/final-snapshot.ts`) that means flipping the delete call
   * from `SkipFinalSnapshot: true` to the API's atomic final-snapshot form
   * (e.g. RDS `DeleteDBInstance(FinalDBSnapshotIdentifier, SkipFinalSnapshot:
   * false)`). The destroy call sites generate the identifier via
   * `buildFinalSnapshotIdentifier()` and only pass it for types in that set
   * AND only when the resource is SDK-routed, so a provider that does not
   * read the field is never silently skipped — unsupported Snapshot-tagged
   * types are refused before the delete, a `provisionedBy: 'cc-api'` atomic
   * type is refused too (Cloud Control `DeleteResource` has no final-snapshot
   * parameter), and `CloudControlProvider.delete` additionally fail-closes
   * if the field ever reaches it.
   *
   * One CFn-documented nuance the RDS provider must apply: a DBInstance that
   * is a member of a DBCluster (`DBClusterIdentifier` present in its
   * properties) is deleted WITHOUT a final snapshot even under `Snapshot`
   * (cluster-level snapshots cover it) — matching CloudFormation.
   *
   * Absent (`undefined`) = no final snapshot: policy is not `Snapshot`, or
   * the user passed `--skip-final-snapshot`.
   */
  finalSnapshotIdentifier?: string;

  /**
   * The policy that governs THIS delete: the EFFECTIVE `DeletionPolicy` on
   * `cdkd destroy` / `cdkd state destroy` and the deploy engine's DELETE of a
   * resource removed from the template (absent filled with CloudFormation's
   * default: `Snapshot` for an RDS cluster or standalone instance, else
   * `Delete`); the `UpdateReplacePolicy` (default
   * `Delete`) on a replacement's delete of the old or new copy; `Snapshot` or
   * `Delete` as classified on a rollback's delete of a created resource
   * (issue #4029). A caller that cannot say leaves it absent.
   *
   * Read by `CloudControlProvider.delete` alone (issue #3993): an RDS cluster
   * or instance leaves Cloud Control's snapshotting delete handler on an
   * EXPLICIT `Delete` (or under {@link skipFinalSnapshot}). An absent policy
   * means CloudFormation's `Snapshot` default for these types (issue #4030),
   * which the caller refuses on the Cloud Control route before any delete.
   */
  deletionPolicy?: string | undefined;

  /**
   * Set by a DESTROY (`cdkd destroy` / `cdkd state destroy`: a top-level
   * stack, a cascading nested child, or one destroyed alone), which vouches
   * that nothing else in its run can have attached
   * the same inline policy name or group membership to the principals this
   * record names (go-to-k/cdkd#4150). The `AWS::IAM::Policy` and
   * `AWS::IAM::UserToGroupAddition` deletes then resolve a principal list
   * recorded as secret references to the names the CURRENT secret value holds,
   * instead of skipping. `importedProducerRegions` is the stack's
   * `producerRegionsFromState(state)`, so a region-less reference a
   * cross-region import recorded stays unresolved (`ambiguous`).
   *
   * A DEPLOY must never set it, including through the destroy runner (a
   * nested stack's removal reaches it from `cdkd deploy`): its
   * template-removal DELETEs run after every CREATE, so on a logical-id move
   * the new resource's attachment lands first and this delete would strip it;
   * a rollback of a failed create has the same shape. Absent means skip, as
   * before.
   *
   * `retryMemo` is ONE object per resource, shared by the runner's retries of
   * that delete, so a retry reuses the first resolution and does not read its
   * own earlier detach as a rotated secret.
   *
   * `recordedRegions` is the deleted record's v12 provenance
   * (`recordedReferenceRegions`, go-to-k/cdkd#4879): a region-less reference
   * it places in a region resolves there instead of reading as `ambiguous`.
   *
   * `producerRegionsIncomplete` marks `importedProducerRegions` as missing an
   * ancestor's regions (a nested child destroyed on its own,
   * go-to-k/cdkd#4887): a region-less reference without a recorded region is
   * then never resolved, as it may be the parent's.
   */
  resolveSecretDerivedPrincipals?:
    | {
        importedProducerRegions: readonly string[];
        producerRegionsIncomplete?: boolean;
        retryMemo?: SecretPrincipalRetryMemo;
        recordedRegions?: ReadonlyMap<string, string>;
      }
    | undefined;

  /**
   * go-to-k/cdkd#7117: an `AWS::IAM::ManagedPolicy` delete detaches every
   * attached principal, not only those its record declares. Set only by that
   * provider's in-`update()` replacement, which deletes the old policy before
   * the stack's roles, users and groups attaching it by ARN have moved to the
   * new one. Every other delete detaches the declared principals and refuses
   * over the rest, as CloudFormation does.
   */
  detachUndeclaredPrincipals?: boolean;

  /**
   * The user passed `--skip-final-snapshot`: no final snapshot of any kind,
   * whatever the policy. Set by the destroy, deploy-removal and rollback
   * create deletes. `CloudControlProvider.delete` reads it to keep an RDS
   * cluster or instance off the registry handler, which would otherwise take
   * its own snapshot (issues #3993, #4029).
   */
  skipFinalSnapshot?: boolean | undefined;

  /**
   * The `attributes` cdkd RECORDED for the resource `physicalId` names
   * (`ResourceState.attributes`), issue #4157: the delete twin of
   * `UpdateContext.recordedAttributes`. A name-addressed resource can be
   * replaced out of band by a DIFFERENT resource under the same name, and a
   * delete by name then destroys something the stack never created
   * (`AWS::CodeCommit::Repository` compares the recorded `RepositoryId`
   * before `DeleteRepository`).
   *
   * Threaded by every `delete()` caller from the record whose `physicalId` it
   * passes: `destroy-runner.ts`, the deploy engine's template-removal and
   * replacement deletes, and the rollback executor's delete arms (a CREATE
   * rollback's only when the state record names the op's physical id).
   *
   * Read-only evidence. ABSENT, or a key missing from it, means "no recorded
   * identity" — a record from before the attribute existed — and the provider
   * keeps its historical by-name delete. Values are as recorded: compare only
   * non-secret identities (ids AWS generates).
   */
  recordedAttributes?: Readonly<Record<string, unknown>> | undefined;

  /**
   * The same record's `ResourceState.acceptedCreateOnlyDrops`
   * (go-to-k/cdkd#6104), the delete twin of
   * `UpdateContext.recordedCreateOnlyDrops`: threaded beside
   * `recordedAttributes`, from the same record, verbatim (malformed = none);
   * a delete of a resource no record names yet passes neither. An
   * `AWS::RDS::DBCluster` delete reads it to tell a plain create from a
   * restore. ABSENT keeps the pre-#6104 reading.
   */
  recordedCreateOnlyDrops?: readonly string[] | undefined;

  /**
   * The record's `noEchoLeaves` (go-to-k/cdkd#4043, schema v11): the
   * coordinates at which its `properties` hold `***` for a `NoEcho` parameter
   * value. Threaded beside `recordedAttributes` by every `delete()` caller.
   * A custom resource reads it to refuse sending the mask to its handler as a
   * `Delete` request's `ResourceProperties`. ABSENT means none recorded. The
   * CALLER decides the coordinates: a record's own field, except a failed
   * CREATE's rollback delete, whose journal bag has no list, so every
   * whole-`***` leaf of it counts there.
   */
  recordedNoEchoLeaves?: readonly (readonly (string | number)[])[] | undefined;

  /**
   * The record's `typedPayloadLeaves` (go-to-k/cdkd#6309): the coordinates of
   * its `properties` a custom resource's `Delete` payload keeps with their
   * JSON type. Threaded beside `recordedNoEchoLeaves`. ABSENT means not
   * known, and the payload keeps the pre-#6309 rule.
   */
  recordedTypedPayloadLeaves?: readonly (readonly (string | number)[])[] | undefined;

  /**
   * The record's `customResourceStackId` (go-to-k/cdkd#7400): the `StackId`
   * a custom resource's `Create` was sent, which its `Delete` sends again.
   * Threaded beside `recordedTypedPayloadLeaves`. ABSENT (a record an earlier
   * cdkd wrote) sends the legacy synthetic `StackId` it was created under.
   */
  recordedCustomResourceStackId?: string | undefined;

  /**
   * Today's values at the record's masked `recordedNoEchoLeaves`
   * coordinates (go-to-k/cdkd#4682), from a caller that holds the template:
   * `cdkd destroy` with the app, and a deploy's replacement delete of a
   * resource still in its template. A custom resource sends them in its
   * `Delete` payload instead of skipping, masking its own messages with
   * `maskSecrets`; a nested-stack row hands them to its child. In memory
   * only: never persisted, logged or put in an error. ABSENT (a template-less
   * command, a template removal, a rollback) keeps the skip.
   */
  noEchoDeleteValues?: NoEchoDeleteValues | undefined;

  /**
   * The destroying stack's template source (go-to-k/cdkd#4682), set by
   * `cdkd destroy` only, so a nested-stack row's child destroy re-resolves
   * from the child's template and the parameters this row hands it.
   */
  noEchoReresolver?: TemplateNoEchoReresolver | undefined;

  /**
   * The delete is part of tearing the WHOLE stack down: set only by
   * `destroy-runner.ts`, i.e. `cdkd destroy` / `cdkd state destroy`. Absent on
   * every deploy-engine delete (template removal, replacement, rollback).
   *
   * Exists for CloudFormation parity where the two phases differ
   * (go-to-k/cdkd#2115): a delete cdkd cannot confirm during a stack DELETE
   * leaves it `DELETE_FAILED` (so the record is kept and the run exits 2),
   * while an UPDATE ignores delete failures in its cleanup phase (so the
   * deploy keeps its warn-and-drop). `CustomResourceProvider.delete` reads it
   * on its backing-Lambda-gone arm, and to choose a skip warning's remedy:
   * `cdkd state orphan <stack>` only here, since on a deploy it would drop the
   * records of the stack's live resources (go-to-k/cdkd#4596).
   */
  stackDestroy?: boolean | undefined;

  /**
   * The delete targets an OLD copy a replacement left to delete
   * (`StackState.supersededResources`, go-to-k/cdkd#5111), set by
   * `deleteSupersededEntry` on every phase. Such a copy has no record of its
   * own to keep: a delete cdkd cannot confirm drops it from state (a destroy
   * after one more attempt), so a skip warning must not promise a kept record
   * or a retry (go-to-k/cdkd#8756).
   */
  supersededCopy?: boolean | undefined;

  /**
   * The stack's own holders of this resource may still hold it at this
   * delete, and are pointed at its replacement afterwards
   * (go-to-k/cdkd#6770): an `AWS::IAM::InstanceProfile` holding a role, a
   * user's membership in a group. Set only where that is so: a same-name
   * re-create's delete-first (`replacement/delete-first.ts`,
   * `update-replace/recreate.ts`, `update-in-place/replace-fallback.ts`, and
   * the rollback's delete-new-first in
   * `replay-reverse-replacement/recreate.ts`), and the role provider's own
   * old-role delete in a `RoleName` update, which runs before the profile's
   * update (go-to-k/cdkd#4461); and every rollback delete of what the
   * rolled-back run created (`replay-orphan-delete.ts`, `replay-failed.ts`,
   * `replay-revert.ts`, `replay-reverse-replacement/finish.ts` /
   * `failures.ts`), whose holders are that run's: a membership a failed
   * create already added, or one no dependency edge orders first. The role
   * and group deletes then remove the resource from the stack's OWN holders
   * before deleting it, and from no other (go-to-k/cdkd#6808): those the
   * records bound around the delete name (`stack-own-holders.ts`: the
   * stack's instance profiles naming the role, its users and
   * `UserToGroupAddition`s naming the group, plus a replayed journal's failed
   * writes), each matched by name and by its recorded `InstanceProfileId` /
   * `UserId` where one is. Any other holder is refused as below.
   *
   * ABSENT on every other delete — a destroy, a template removal, a nested
   * child's teardown, a replaced copy's cleanup-phase or superseded delete —
   * and there those deletes refuse a holder the
   * run did not remove, as CloudFormation's delete handler (which holds no
   * `iam:RemoveRoleFromInstanceProfile` / `iam:RemoveUserFromGroup`) fails
   * with `DeleteConflict`. Absent is the safe side: a new delete site that
   * forgets it refuses rather than changing a resource outside the stack.
   */
  stackHoldersStillAttached?: boolean | undefined;

  /**
   * A PRINTING masker over the secret-derived name needles of EVERY record of
   * the stack, retained ones included (go-to-k/cdkd#6772), for a refusal that
   * names resources OTHER than the one deleted: the profiles still holding a
   * role, a group's members, a bucket's tables or indexes. `maskSecrets` holds
   * only the deleted record's own names and those it reads, and a role does
   * not read the profile that blocks it. The builders also union in the bags
   * `maskSecrets` masks with, so one pass masks overlapping needles
   * (go-to-k/cdkd#4049). Apply it through {@link holderRefusalMask}.
   *
   * PRINTING ONLY, NEVER A JUDGE: a provider asks `maskSecrets` whether a
   * value is secret-derived (`isSecretDerivedValue`, a withheld pasteable
   * command), and a stack-wide needle there would misjudge every sibling's
   * name. Absent, the refusal masks with `maskSecrets` alone.
   */
  maskStackSecretNames?: ((text: string) => string) | undefined;

  /**
   * The delete removes what a CREATE proved it made before failing
   * (go-to-k/cdkd#1710): no state record ever held it, and `properties` is the
   * ATTEMPTED bag. Set only by the rollback executor's failed-CREATE delete
   * arm, which every path reaching such a journal entry runs (the automatic
   * rollback, `cdkd rollback`, `cdkd destroy`, a successful deploy's settle).
   *
   * A provider whose resource is a write onto a target others can also write
   * (`AWS::SQS::QueuePolicy`, go-to-k/cdkd#4612) removes it only where the
   * target still carries what the attempt wrote: a later writer, in any record
   * or outside cdkd, has replaced it.
   */
  failedCreateOrphan?: boolean | undefined;

  /** DynamoDB TableId returned by the failed CREATE, including on replay. Used
   * only to recheck a delayed delete when there is no state record. */
  failedCreateTableId?: string | undefined;

  /**
   * With {@link failedCreateOrphan}: re-resolve the attempted bag's
   * `{{resolve:...}}` references, which the journal stores redacted, for a
   * provider that compares it with what AWS holds. Lazy, so a provider that
   * does not compare fetches no secret. Throws when a reference cannot be
   * resolved.
   */
  resolveAttemptedProperties?: (() => Promise<Record<string, unknown> | undefined>) | undefined;

  /**
   * With {@link failedCreateOrphan}, on a successful deploy's settle only:
   * the final records of the resources this deploy wrote. A target one of
   * them names was written seconds ago, and a read of it may still return
   * what was there before (SQS takes up to 60 seconds), so a provider that
   * compares live content leaves such a target instead (go-to-k/cdkd#4612).
   */
  writtenThisRun?:
    | ReadonlyArray<{
        resourceType?: unknown;
        physicalId?: unknown;
        attributes?: unknown;
        properties?: unknown;
      }>
    | undefined;
}

/**
 * How a role or group delete's holder refusal (go-to-k/cdkd#6750, #6770)
 * names the run it refused in, and the step after the fix: a destroy's
 * wording only on a destroy, since the same refusal also fires on a deploy's
 * removal and on a rollback.
 */
export function holderRefusalRun(context: DeleteContext | undefined): {
  noun: string;
  again: string;
  rerun: string;
} {
  return context?.stackDestroy === true
    ? { noun: 'destroy', again: 'destroy again', rerun: 'run the destroy again' }
    : { noun: 'run', again: 'run the command again', rerun: 'run the command again' };
}

/**
 * The masker of a refusal naming resources other than the one deleted
 * (go-to-k/cdkd#6772): the stack-wide names first
 * ({@link DeleteContext.maskStackSecretNames}, a superset union where its
 * builder could form one), then the delete's own `mask`. For a printed
 * message only; never hand it to a judge.
 */
export function holderRefusalMask(
  context: DeleteContext | undefined,
  mask: (text: string) => string
): (text: string) => string {
  const stack = context?.maskStackSecretNames;
  return stack === undefined ? mask : (text) => mask(stack(text));
}

/**
 * WHICH CALL THIS CHECK IS GUARDING (issue #2301).
 *
 * `'not-found'` (the default, and the only phase before issue #2301) is the
 * REACTIVE use: the AWS client answered `*NotFound` and the caller is about to
 * treat that as idempotent delete success. `'pre-delete'` / `'pre-update'` are
 * the PRE-FLIGHT uses: nothing has been sent yet, and the question is whether
 * the physical id recorded in state names a resource this client can act on at
 * all.
 *
 * The distinction is only about the MESSAGE. The comparison, the unset /
 * matching / mismatching outcomes and the thrown type are identical in all
 * three, deliberately: a second copy of the comparison is how the two halves
 * drift apart. But the reactive message ("Refusing to treat NotFound as
 * idempotent delete success") is actively misleading on a pre-flight, where no
 * `NotFound` was involved and no state record is about to be stripped.
 */
export type RegionCheckPhase = 'not-found' | 'pre-delete' | 'pre-update';

/**
 * Verify that the AWS client's region matches the region the resource is
 * expected to live in — before treating a `NotFound` error as idempotent
 * delete success (`phase: 'not-found'`), or before issuing a mutating call
 * against a state-recorded physical id at all (`'pre-delete'` /
 * `'pre-update'`, issue #2301).
 *
 * Why: a destroy run with the wrong region would otherwise receive
 * `*NotFound` for every resource and silently strip them all from state,
 * leaving the actual AWS resources orphaned in the real region. The
 * silent-failure incident that motivated this check was a Lambda in
 * `us-west-2` removed from state by a destroy that ran with a `us-east-1`
 * client.
 *
 * And a `NotFound` is not the only way that ends badly, which is what the
 * pre-flight phases add: many physical ids are names rather than ARNs, so the
 * same name usually EXISTS in the client's region too (the same stack deployed
 * twice, or cdkd's own `resource-name.ts` deriving an identical name from an
 * identical stack + logical id). Then the wrong-region call never errors — it
 * succeeds against the wrong resource. That path is unrecoverable on delete
 * and a misapplied configuration on update, and neither ever reaches the
 * `NotFound` branch this helper originally lived on.
 *
 * Behavior (identical in every phase):
 * - If `expectedRegion` is unset, this is a no-op (back-compat: existing
 *   idempotent semantics preserved for callers that have not been
 *   threaded with state region). An EMPTY string counts as unset — a caller
 *   typed `region: string` can hand one over, and refusing on it would make
 *   this guard reject its own default.
 * - If `clientRegion` matches `expectedRegion`, returns silently.
 * - Otherwise throws `ProvisioningError` so the caller surfaces the
 *   mismatch instead of swallowing the NotFound / issuing the call.
 *
 * @param clientRegion Region resolved from the AWS SDK client config
 *   (typically `await client.config.region()`).
 * @param expectedRegion Region recorded in stack state, or undefined if
 *   the caller has no expected region.
 * @param resourceType CloudFormation resource type, used in the error
 *   message and on the thrown ProvisioningError.
 * @param logicalId Logical ID of the resource, used in the error message
 *   and on the thrown ProvisioningError.
 * @param physicalId Optional physical ID, carried on the thrown
 *   ProvisioningError.
 * @param phase Which call is being guarded — see {@link RegionCheckPhase}.
 *   Defaults to the historical `'not-found'` so every pre-#2301 call site
 *   keeps its exact wording.
 * @param endpoint `'global'` for a service whose SDK sends every region to
 *   one endpoint (CloudFront, issue #2613). Its mismatch still refuses, but
 *   the pre-flight message does not claim the call would reach a different
 *   resource: it would reach the same one, through a client that was not
 *   built for the stack the record belongs to.
 */
export function assertRegionMatch(
  clientRegion: string | undefined,
  expectedRegion: string | undefined,
  resourceType: string,
  logicalId: string,
  physicalId?: string,
  phase: RegionCheckPhase = 'not-found',
  endpoint: 'regional' | 'global' = 'regional'
): void {
  if (!expectedRegion) {
    // Back-compat: caller did not supply state region, preserve previous
    // idempotent behavior.
    return;
  }

  if (!clientRegion) {
    throw new ProvisioningError(
      phase === 'not-found'
        ? `Refusing to treat NotFound as idempotent delete success for ${logicalId} ` +
            `(${resourceType}): AWS client region is unknown but stack state expects ` +
            `${expectedRegion}. The resource may exist in ${expectedRegion} and would ` +
            `be silently removed from state if this NotFound were trusted.`
        : `Refusing to ${phaseVerb(phase)} ${logicalId} (${resourceType}): AWS client ` +
            `region is unknown but stack state records the resource in ${expectedRegion}. ` +
            (endpoint === 'global'
              ? `cdkd cannot confirm that this client was built for the stack this record ` +
                `belongs to, so the ${phaseVerb(phase)} is not issued. Point the `
              : `cdkd cannot confirm that the physical id recorded in state names the resource ` +
                `this client would act on, so the ${phaseVerb(phase)} is not issued. Point the `) +
            `AWS client at ${expectedRegion} (AWS_REGION or your AWS profile) and re-run.`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  if (clientRegion !== expectedRegion) {
    throw new ProvisioningError(
      phase === 'not-found'
        ? `Refusing to treat NotFound as idempotent delete success for ${logicalId} ` +
            `(${resourceType}): AWS client region ${clientRegion} does not match stack ` +
            `state region ${expectedRegion}. The resource likely still exists in ` +
            `${expectedRegion}; rerun the destroy with the correct region (e.g. ` +
            `--region ${expectedRegion}).`
        : `Refusing to ${phaseVerb(phase)} ${logicalId} (${resourceType}): AWS client ` +
            `region ${clientRegion} does not match stack state region ${expectedRegion}. ` +
            (endpoint === 'global'
              ? `This service has one global endpoint, so the call would reach the same ` +
                `resource, but a client in ${clientRegion} was not built for the stack ` +
                `this ${expectedRegion} record belongs to, so the ${phaseVerb(phase)} is ` +
                `not issued. `
              : `The physical id recorded in cdkd state names a resource in ${expectedRegion}, ` +
                `so this ${phaseVerb(phase)} would act on whatever carries that id in ` +
                `${clientRegion} instead — which for a name-shaped physical id is a different ` +
                `resource that usually exists. `) +
            `Point the AWS client at ${expectedRegion} ` +
            `(AWS_REGION or your AWS profile) and re-run; when the run spans several ` +
            `regions at once (cdkd drift --all), select the stacks in one region per run, ` +
            `because no single client region is correct for all of them. If the recorded ` +
            `region is the wrong one, correct the state record (cdkd state show).`,
      resourceType,
      logicalId,
      physicalId
    );
  }
}

/**
 * The operation a pre-flight phase is about to issue, for the message.
 *
 * `'not-found'` is EXCLUDED from the parameter type rather than mapped to a
 * verb: both call sites already sit in the `else` of a
 * `phase === 'not-found' ? ... : ...`, so an arm answering for it would be
 * unreachable, and an unreachable arm is a claim no test can hold to account.
 */
function phaseVerb(phase: Exclude<RegionCheckPhase, 'not-found'>): string {
  return phase === 'pre-update' ? 'update' : 'delete';
}
