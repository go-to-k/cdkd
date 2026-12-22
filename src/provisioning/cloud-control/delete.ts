import type { CloudControlProvider } from '../cloud-control-provider.js';
import { assertNoUnmeasuredProtection } from '../unmeasured-protection.js';
import { DeleteResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import {
  ec2InstanceProtectionSite,
  isTerminationProtectionPropagationError,
  observeThenDisableInstanceApiTermination,
  reDisableInstanceApiTermination,
  reEnableInstanceApiTermination,
  TERMINATION_PROTECTION_MAX_ATTEMPTS,
} from '../ec2-termination-protection.js';
import {
  deleteWithProtectionCompensation,
  protectionFlipKey,
  type ProtectionFlipRecord,
} from '../providers/deletion-protection-compensation.js';
import { deleteEc2VolumeDirect } from '../ec2-volume-delete.js';
import { directDeleteRegion } from './write-only-delete-parameters.js';
import { directDeleteFor } from './model-dependent-deletes.js';
import { isStrongGlobalTable } from './global-table-mrsc-delete.js';
import type { DynamoDBGlobalTableProvider } from '../providers/dynamodb-globaltable-provider.js';
import type { EC2Client } from '@aws-sdk/client-ec2';
import { ProvisioningError } from '../../utils/error-handler.js';
import { isMarkedNotGone, markNotGone } from '../not-gone.js';
import { deleteAutomatedBackupsInput } from '../providers/rds/shared.js';
import { liveGlobalClusterOf } from './write-only-delete-parameters/rds-global-member.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { withIndeterminateGuard } from '../../deployment/delete-outcome.js';
import { standaloneInlinePolicyHandedOff } from '../../deployment/inline-policy-claims.js';
import { survivingHolderOfPhysicalId } from '../surviving-holders.js';
import { readParentSlot } from './parent-slot.js';
import { safeMsg } from '../../utils/display-safe.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import type { DeleteContext } from '../region-check.js';
import { ccProtectionProperty, ccProtectionSite } from '../cc-protection-properties.js';
import { innerWaitCapMs } from '../slow-cc-operation-timeouts.js';
import type { ResourceDeleteResult, IndeterminateGuard } from '../../types/resource.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import {
  isTransientPollFailure,
  isCcDeleteGoneError,
  markNotGoneOnNeedle,
} from './poll-failure.js';
import {
  ccDeleteHandsOff,
  deletesThroughSdkProvider,
  type ProtectedEc2Instance,
  ccDeleteMayHaveActed,
} from './delete-guards.js';
import { IdScrubLog, inIdLogScope, holdsSecretDerivedLeaf } from './id-log.js';
import {
  UNSETTLED_DELETE_DELAY_MS,
  UNSETTLED_DELETE_RESENDS,
  forgetUnsettledDeleteBudget,
  isUnsettledDeleteFailure,
  regionOrUndefined,
  takeUnsettledDeleteResend,
  waitUnlessInterrupted,
} from './handler-settle.js';
import { clientCertificateRefusal } from './apigw-stage-referent.js';
import { runCcDeleteAround, runCcPreDeleteStep } from './sdk-pre-delete-parity.js';
import { assertRecordedIdentityBeforeCcDelete } from './delete-identity.js';
import { CC_ROUTED_SDK_SNAPSHOT_TYPES, ccSdkHandOffAccepts } from '../final-snapshot.js';
import { ipamPoolCidrReleaseBudgetMs, MAX_IPAM_RECHECKS } from '../ipam-pool-cidr-release.js';
import { awaitIpamPoolCidrRelease, isCidrHasAllocationsRefusal } from './delete-ipam-release.js';
import { confirmDeleteNotFound } from './delete-false-not-found.js';
import {
  isResourceDeadlineStop,
  throwIfDeadlineExpired,
  deadlineRetrySleep,
} from '../../deployment/resource-deadline.js';

/**
 * go-to-k/cdkd#7394: types whose Cloud Control identifier is also the SDK
 * provider's physical id, so a same-id holder on EITHER route names the same
 * object (`AWS::SNS::Subscription`: both record the subscription ARN). Any
 * other type takes a Cloud Control holder only: an SDK physical id is not
 * always the Cloud Control identifier (an API Gateway stage name). The queue
 * and topic policy types need no entry: they are `NON_PROVISIONABLE`, so no
 * record of theirs is on this route (`DeleteResource` answers
 * `UnsupportedActionException`, measured).
 */
export const SAME_ID_ON_BOTH_ROUTES: ReadonlySet<string> = new Set(['AWS::SNS::Subscription']);

/**
 * Delete a resource using Cloud Control API.
 *
 * Runs under an {@link IdScrubLog} (go-to-k/cdkd#3869). The evidence is
 * the bag: a `{{resolve:` reference or `***` there, which is how state keeps
 * a secret leaf, or a plaintext leaf the caller's `DeleteContext.maskSecrets`
 * changes, which is how an in-process rollback's resolved bag shows one
 * (go-to-k/cdkd#2007).
 */
export async function deleteImpl(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  assertNoUnmeasuredProtection(resourceType, properties);
  const mask = maskerOrIdentity(context?.maskSecrets);
  const idLog = new IdScrubLog(this.logger, mask, holdsSecretDerivedLeaf(properties, mask));
  idLog.addId(physicalId);
  const result = await inIdLogScope(idLog, () =>
    this.deleteInIdLogScope(logicalId, physicalId, resourceType, properties, context)
  );
  // A guard or skip reason can name the id and is both printed and persisted.
  if (!idLog.withheld || !result) return result;
  return {
    ...result,
    ...(result.outcome === 'skipped' && { reason: idLog.scrub(result.reason) }),
    ...(Array.isArray(result.indeterminateGuards) && {
      indeterminateGuards: result.indeterminateGuards.map((guard) => ({
        ...guard,
        reason: idLog.scrub(guard.reason),
      })),
    }),
  };
}

export async function deleteInIdLogScope(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context: DeleteContext | undefined
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(`Deleting resource ${logicalId} (${resourceType}), physical ID: ${physicalId}`);

  // Fail closed on `DeletionPolicy: Snapshot` (issue #1352): Cloud Control
  // `DeleteResource` has no final-snapshot parameter, so this provider
  // CANNOT honor `finalSnapshotIdentifier` itself. An RDS cluster or
  // instance, a Neptune cluster, a cache cluster or a DocumentDB cluster its
  // SDK provider can delete is handed to it below with the identifier
  // (go-to-k/cdkd#7906, go-to-k/cdkd#7915, go-to-k/cdkd#8543); the call sites refuse
  // every other cc-api-routed atomic type before the delete, so this is
  // defense-in-depth against a call site passing the field to a provider
  // that would silently ignore it — the exact silent data loss the field
  // exists to prevent. A cluster whose recorded `GlobalClusterIdentifier`
  // keeps it on Cloud Control is refused here.
  if (
    context?.finalSnapshotIdentifier !== undefined &&
    !ccSdkHandOffAccepts(resourceType, properties)
  ) {
    throw new ProvisioningError(
      `${logicalId} (${resourceType}) requires a final snapshot ` +
        `(DeletionPolicy: Snapshot), but the Cloud Control API delete route has no ` +
        `final-snapshot parameter. Re-run with --skip-final-snapshot after snapshotting ` +
        `manually, or retain the resource.`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  // Issue #2301 item 2: the record's region, checked UNCONDITIONALLY and for
  // EVERY Cloud-Control-routed type, before anything below runs.
  //
  // Until this existed, `assertRegionMatch` ran only in the `NotFound` arm of
  // the catch block at the bottom of this method -- which a wrong-region
  // delete usually never reaches. A Cloud Control `Identifier` is most often
  // a NAME, and the same name commonly exists in the client's region too
  // (the same stack deployed to two regions; cdkd's own `resource-name.ts`
  // derives an identical name from an identical stack + logical id). So the
  // delete succeeds -- against the wrong resource, unrecoverably -- and the
  // guard that was supposed to catch it sat on the branch that error never
  // takes. The hardening costs ZERO API calls beyond resolving the client's
  // own configured region, and it is type-INDEPENDENT: unlike
  // `confirmDeleteTargetIdentity` below it is not about S3, the global
  // bucket namespace, or the region redirect.
  //
  // Ordering against the two neighbours here is deliberate. It comes AFTER
  // the `finalSnapshotIdentifier` fail-closed above, which is a pure
  // context-shape refusal needing no I/O, and BEFORE
  // `confirmDeleteTargetIdentity`, which spends a `GetBucketLocation`: when
  // both would refuse, the cheaper and more general answer should win.
  //
  // The `update()` twin is at the top of `update()` (issue #2301 item 1);
  // `UpdateContext` now carries `expectedRegion` for it.
  await this.assertRecordedRegionAgainstClient(
    'pre-delete',
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId
  );

  // go-to-k/cdkd#4821: a standalone inline policy whose (principal, name)
  // another resource of this deploy has ALREADY written (a completed
  // writer, `context.inlinePolicyClaimed`) is a name handed off, not one to
  // remove: deleting it would strip that writer's live grant. Anything the
  // predicate cannot answer deletes, as before, and so does a physical id
  // that does not name the same policy.
  if (
    standaloneInlinePolicyHandedOff(
      resourceType,
      properties,
      context?.inlinePolicyClaimed,
      physicalId
    )
  ) {
    // The logical id only: a policy or principal name can be secret-derived.
    this.logger.info(
      `  ${logicalId}: not deleting its inline policy, which another resource of this deploy now holds under the same name`
    );
    return;
  }

  // go-to-k/cdkd#7372: a Cloud Control create can hand back the object an
  // existing identifier names (`AWS::EC2::VPCDHCPOptionsAssociation`, measured):
  // another surviving Cloud Control record carrying it names the same object.
  // An SDK record too where its physical id is that identifier (#7394).
  const holder = survivingHolderOfPhysicalId(
    resourceType,
    logicalId,
    physicalId,
    (record) => record.provisionedBy === 'cc-api' || SAME_ID_ON_BOTH_ROUTES.has(resourceType)
  );
  if (holder !== undefined) {
    // The logical ids only: the identifier can spell a secret-derived name.
    this.logger.info(
      safeMsg`  ${logicalId}: ${holder[0]} of this stack names the same resource, so it was left in place`
    );
    return;
  }
  // go-to-k/cdkd#8076: a parent slot holding another value is not this record's.
  const slot = await readParentSlot(
    resourceType,
    logicalId,
    physicalId,
    () => this.ccClientRegion(),
    (m) => this.logger.debug(m)
  );
  if (slot?.kind === 'moved') {
    this.logger.info(
      safeMsg`  ${logicalId}: its ${slot.slot.parent} is on another ${slot.slot.value} now, so it was left as it is`
    );
    return;
  }

  // Pre-flight identity confirmation (issue #2283). Deliberately placed
  // ahead of EVERY mutating step below -- the `--remove-protection` flips,
  // the SDK delegations, and the `DeleteResource` itself -- because a
  // protection flip or an ASG force-delete against the wrong resource is
  // already damage, not merely a wasted call.
  //
  // The ordering is fenced by `cloud-control-s3-delete-identity-2283.test.ts`,
  // which injects a protection entry for the bucket type; the SDK delegations
  // below stay unfenced (fencing one would be a routing change).
  // Issue #2301 item 3: a guard that could NOT answer proceeds, but the
  // outcome must survive the run. A provider cannot reach the deployment-event
  // recorder, so the verdict rides out on `ResourceDeleteResult` and the
  // destroy runner persists it. Every `return` below this line therefore has
  // to carry it — see `withIndeterminateGuard`.
  const indeterminateGuard = await this.confirmDeleteTargetIdentity(
    logicalId,
    resourceType,
    physicalId,
    context
  );

  // `--remove-protection` for an `AWS::AutoScaling::AutoScalingGroup` routed
  // through Cloud Control (its template set an SDK-unwired property such as
  // `InstanceId`, so the #614 routing rule sent the whole resource
  // via Cloud Control instead of the SDK ASGProvider). Cloud Control's
  // DeleteResource cannot ForceDelete the group, clear its
  // `DeletionProtection`, or terminate the EC2-level termination-protected
  // instances the group launched — so a bare CC delete of a protected ASG
  // fails (or leaves the group + instances behind). Delegate to the SDK
  // ASGProvider, which owns the full protected force-delete sequence (group
  // `DeletionProtection` flip -> per-instance `DisableApiTermination` flip ->
  // `DeleteAutoScalingGroup(ForceDelete: true)` -> wait-gone). This keeps a
  // single source of truth for protected-ASG deletion shared across both
  // routing paths (issue #798; the SDK path is issue #796). `context` carries
  // `expectedRegion`, so the delegated provider's region check is preserved.
  if (ccDeleteHandsOff('asg', resourceType, context)) {
    this.logger.debug(
      `Delegating protected AutoScalingGroup ${logicalId} delete to the SDK ASGProvider (Cloud Control cannot force-delete a protected ASG)`
    );
    const { ASGProvider } = await import('../providers/asg-provider.js');
    // Issue #1778: PROPAGATE the delegate's verdict instead of discarding it.
    //
    // The contract for a delegating caller had two candidate shapes: assert
    // the delegate cannot skip, or pass its outcome upward. Propagation wins
    // for the same reason `NestedStackProvider.delete` propagates the child
    // runner's `skippedCount` / `interrupted` — the whole point of the
    // #1752 mechanism is that "the provider returned normally" is NOT the
    // same claim as "the resource is gone". Swallowing the delegate's
    // `'skipped'` here would make the destroy runner print
    // `✓ <id> (AWS::AutoScaling::AutoScalingGroup) deleted`, drop the state
    // record and exit 0 over an ASG the SDK provider explicitly said it
    // could not address. An assertion, by contrast, would have to be
    // re-verified every time `ASGProvider.delete` grows an arm (issue #1770
    // is adding exactly that class of arm elsewhere), and it fails LOUDLY on
    // a case the delegate considers merely unaddressable.
    //
    // Typed through the `ResourceProvider` interface deliberately: it is the
    // interface's `Promise<void | ResourceDeleteResult>` that keeps this
    // forwarding correct if `ASGProvider.delete` widens its own concrete
    // return type later, so no edit is needed here when it does.
    //
    // Looked up AFTER the import's `await`, so two concurrent deletes in one
    // region cannot each build a delegate and leave one's flips behind.
    const delegateRegion = ambientRegion();
    let asgProvider = this.asgDeleteDelegates.get(delegateRegion);
    if (asgProvider === undefined) {
      asgProvider = new ASGProvider();
      this.asgDeleteDelegates.set(delegateRegion, asgProvider);
    }
    // Issue #2301 item 3: the pre-flight ran HERE, before the delegation, so
    // its verdict is this provider's to report — the delegate never saw it
    // and cannot. Merged into whichever outcome the delegate returned rather
    // than replacing it, for the same reason the delegate's `'skipped'` is
    // propagated at all: the two facts are independent.
    //
    // UNREACHABLE with today's tables (`AWS::AutoScaling::AutoScalingGroup`
    // is not in `CC_DELETE_IDENTITY_CHECKED_TYPES`, so `indeterminateGuard`
    // is always `undefined` here) and written anyway, because the alternative
    // is a silent drop the day a delegating type joins that set.
    return withIndeterminateGuard(
      await asgProvider.delete(logicalId, physicalId, resourceType, properties, context),
      indeterminateGuard
    );
  }

  // Cloud Control's handler deletes every access key of the user; the SDK delete strips only the
  // keys the operating stack owns and refuses the rest, as CloudFormation's DeleteConflict does.
  if (ccDeleteHandsOff('iam-user', resourceType, context)) {
    const { IAMUserGroupProvider } = await import('../providers/iam-user-group-provider.js');
    return withIndeterminateGuard(
      await new IAMUserGroupProvider().delete(
        logicalId,
        physicalId,
        resourceType,
        properties,
        context
      ),
      indeterminateGuard
    );
  }

  // `--remove-protection` for an `AWS::EMR::Cluster` routed through Cloud
  // Control (#6975: the type gained handlers, so an SDK-unhandled property
  // sends it there). `TerminationProtected` makes `DeleteResource` fail, and
  // the SDK provider owns the flip-then-terminate sequence and its #2204
  // compensation, addressing the cluster by the same `j-` id Cloud Control
  // records. Its verdict is propagated, as the ASG delegate's is.
  if (ccDeleteHandsOff('emr', resourceType, context)) {
    this.logger.debug(
      safeMsg`Delegating protected EMR cluster ${logicalId} delete to the SDK EMRClusterProvider (Cloud Control cannot lift termination protection)`
    );
    const { EMRClusterProvider } = await import('../providers/emr-cluster-provider.js');
    return withIndeterminateGuard(
      await new EMRClusterProvider().delete(
        logicalId,
        physicalId,
        resourceType,
        properties,
        context
      ),
      indeterminateGuard
    );
  }

  // go-to-k/cdkd#6666: a record holding an AWS-minted id (an IAM role's
  // `RoleId`, an RDS instance's `DbiResourceId`, ...) is compared with the
  // live resource holding its name before anything below sends a request,
  // the RDS hand-off to the SDK provider included: that provider deletes by
  // identifier too and does not compare the recorded id. No type in the
  // identity table is in either `--remove-protection` table or the ASG
  // delegation, so nothing mutating precedes it. Every other record returns
  // before any call.
  await assertRecordedIdentityBeforeCcDelete.call(
    this,
    logicalId,
    resourceType,
    physicalId,
    context
  );

  // go-to-k/cdkd#8541: a strong consistency global table goes to its SDK
  // provider, the same delegate #8549's protected-table branch below uses, so
  // a protected strong table gets the batched drop AND the protection flips.
  if (ccDeleteHandsOff('mrsc-global-table', resourceType, context)) {
    const delegate = await this.sdkDeleteDelegateInCcRegion(resourceType, logicalId, physicalId);
    if (
      await isStrongGlobalTable.call(
        this,
        delegate as DynamoDBGlobalTableProvider,
        logicalId,
        physicalId,
        properties
      )
    ) {
      // prettier-ignore
      return withIndeterminateGuard(
        await delegate.delete(logicalId, physicalId, resourceType, properties, context),
        indeterminateGuard
      );
    }
  }

  // Issue #3993: under an explicit `DeletionPolicy: Delete`, or when the user
  // opted out with `--skip-final-snapshot` (#4029), an RDS cluster or
  // instance, or a Neptune cluster (#4029), is deleted through its SDK
  // provider, never `DeleteResource`. The registry handler takes a final
  // snapshot whenever the request's `snapshotRequested` is null, and Cloud
  // Control always leaves it null, so every Cloud Control delete left an
  // untagged snapshot behind. Under a `Snapshot` policy, explicit or
  // CloudFormation's absent default (#4030), the caller builds a
  // `finalSnapshotIdentifier` and the SDK provider takes that snapshot
  // (go-to-k/cdkd#7906); a cluster that cannot go there failed closed above.
  // A live RDS read replica or cluster member (go-to-k/cdkd#6047) carries
  // no identifier and reaches `DeleteResource` below: the handler takes no
  // snapshot of either.
  // go-to-k/cdkd#7915, #8543: a cache cluster or DocumentDB cluster goes to its
  // SDK provider only for the final snapshot; its handler takes none of its
  // own, so any other delete stays on `DeleteResource`.
  if (ccDeleteHandsOff('final-snapshot', resourceType, context)) {
    const delegate = await this.sdkDeleteDelegateInCcRegion(resourceType, logicalId, physicalId);
    return withIndeterminateGuard(
      await delegate.delete(logicalId, physicalId, resourceType, properties, context),
      indeterminateGuard
    );
  }
  if (ccDeleteHandsOff('no-snapshot', resourceType, context)) {
    if (deletesThroughSdkProvider(resourceType, properties)) {
      const delegate = await this.sdkDeleteDelegateInCcRegion(resourceType, logicalId, physicalId);
      return withIndeterminateGuard(
        await delegate.delete(logicalId, physicalId, resourceType, properties, context),
        indeterminateGuard
      );
    }
    // go-to-k/cdkd#7547: a record declaring DeleteAutomatedBackups false
    // reads its global cluster live, so RDSProvider can detach it by name and
    // keep the automated backups the Cloud Control handler would remove.
    // Every other record makes no extra call.
    if (
      resourceType === 'AWS::RDS::DBCluster' &&
      deleteAutomatedBackupsInput(properties).DeleteAutomatedBackups === false
    ) {
      const delegate = await this.sdkDeleteDelegateInCcRegion(resourceType, logicalId, physicalId);
      const global = await liveGlobalClusterOf({
        region: await directDeleteRegion(
          this.cloudControlClient,
          resourceType,
          logicalId,
          physicalId
        ),
        physicalId,
        logicalId,
        logger: this.logger,
      });
      if (global !== undefined) {
        const { GlobalClusterIdentifier: _unreadable, ...rest } = properties ?? {};
        const resolved = global === null ? rest : { ...rest, GlobalClusterIdentifier: global };
        return withIndeterminateGuard(
          await delegate.delete(logicalId, physicalId, resourceType, resolved, context),
          indeterminateGuard
        );
      }
    }
    this.logger.warn(
      safeMsg`${logicalId} (${resourceType}) records a GlobalClusterIdentifier cdkd cannot detach it from, so it is deleted through ` +
        `Cloud Control, which handles the global-cluster membership. Its handler ` +
        safeMsg`can take a manual final snapshot of ${physicalId}, which cdkd does not record; ` +
        `delete it yourself if you do not want it.`
    );
  }

  // `--remove-protection` for an `AWS::EC2::Instance` routed through Cloud
  // Control (e.g. its template tripped the #614 SDK-unwired routing): Cloud
  // Control's DeleteResource has no notion of `DisableApiTermination`, so it
  // 400s "The instance ... may not be terminated. Modify its
  // 'disableApiTermination' instance attribute and try again." We flip the
  // attribute off first, then retry the delete through the modify->delete
  // propagation window (the modify WRITE lags the delete READ — see
  // ec2-termination-protection.ts). Gated on removeProtection so a protected
  // instance destroyed WITHOUT the flag still fails fast.
  const isProtectedEc2Instance =
    context?.removeProtection === true && resourceType === 'AWS::EC2::Instance';

  // go-to-k/cdkd#8543: `--remove-protection` for a type whose protection only
  // its SDK provider can lift (`REMOVE_PROTECTION_SDK_DELETE_FAMILIES`). The
  // delegate is pinned to this provider's Cloud Control client region, as the
  // final-snapshot hand-off's is, and its verdict is propagated. A cluster
  // whose recorded `GlobalClusterIdentifier` the SDK provider cannot detach
  // from stays here, as it does for the final snapshot.
  if (
    ccDeleteHandsOff('remove-protection', resourceType, context) &&
    (!CC_ROUTED_SDK_SNAPSHOT_TYPES.has(resourceType) ||
      ccSdkHandOffAccepts(resourceType, properties))
  ) {
    const delegate = await this.sdkDeleteDelegateInCcRegion(resourceType, logicalId, physicalId);
    return withIndeterminateGuard(
      await delegate.delete(logicalId, physicalId, resourceType, properties, context),
      indeterminateGuard
    );
  }

  // `--remove-protection` for CC-routed types whose deletion protection is
  // an ordinary top-level property (issues #1312 / #1314, e.g.
  // `AWS::DSQL::Cluster.DeletionProtectionEnabled`): set it to its "off"
  // value in-place via a CC UpdateResource patch, then proceed with the
  // normal delete. Best-effort — the flip is idempotent, and if it fails
  // (throttle, IAM, unexpected schema) the delete below surfaces the real
  // error, matching the EC2 `DisableApiTermination` precedent above. Gated
  // on removeProtection so a protected resource destroyed WITHOUT the flag
  // still fails fast.
  const protectionEntry =
    context?.removeProtection === true ? ccProtectionProperty(resourceType) : undefined;

  // go-to-k/cdkd#8649: the SDK delete's pre-delete step a cc-api record skips.
  await runCcPreDeleteStep(this, resourceType, logicalId, physicalId);
  const swept = await this.unsubscribeBeforeCcTopicDelete(resourceType, logicalId, physicalId, properties, context); // prettier-ignore
  if (!isProtectedEc2Instance && protectionEntry === undefined) {
    // go-to-k/cdkd#8667: the SDK delete's steps around its delete call.
    return swept(
      runCcDeleteAround(this, resourceType, logicalId, physicalId, properties, context, () =>
        this.deleteThroughCloudControl(
          logicalId,
          physicalId,
          resourceType,
          context,
          indeterminateGuard,
          undefined,
          undefined,
          properties
        )
      )
    );
  }

  // Issue #2204: either flip runs under the compensation boundary, so a
  // delete that then fails TERMINALLY puts back the guard this run turned
  // off. Only these two arms enter it: every other Cloud Control delete
  // flips nothing and keeps the path above, untouched.
  //
  // The instance's EC2 client is pinned to the region the pre-flight vetted,
  // as a volume's is: the flip, the delete's re-flips and the compensation
  // all go through it, and the compensation's restore command names the
  // state's region.
  const ec2Client = isProtectedEc2Instance
    ? await this.ec2ClientInCcRegion(resourceType, logicalId, physicalId)
    : undefined;
  // The region the compensation's commands name: the state's, else the
  // client's own (a pre-v2 state record carries none), so a pasted command
  // never falls back to the operator's default region.
  const commandRegion = context?.expectedRegion?.trim() || (await this.ccClientRegion());
  const site =
    ec2Client !== undefined
      ? ec2InstanceProtectionSite(physicalId, commandRegion)
      : ccProtectionSite(resourceType, physicalId, protectionEntry!, commandRegion);
  let result: void | ResourceDeleteResult = undefined;
  await deleteWithProtectionCompensation({
    registry: this.protectionFlips,
    key: protectionFlipKey(resourceType, physicalId, context?.expectedRegion),
    run: async (flip) => {
      // go-to-k/cdkd#8837: checked once before the flip; a stop after it
      // fails the delete, whose compensation re-enables the guard.
      throwIfDeadlineExpired();
      let protectedEc2: ProtectedEc2Instance | undefined;
      if (ec2Client !== undefined) {
        protectedEc2 = {
          client: ec2Client,
          observedOn: await observeThenDisableInstanceApiTermination(
            ec2Client,
            physicalId,
            flip,
            this.logger
          ),
        };
      } else {
        // Read the live value first, then flip (issue #2204). The flip
        // itself stays unconditional: recorded properties can be stale vs.
        // an out-of-band console/CLI flip, and the patch is idempotent.
        await this.observeThenDisableCcProtection(
          logicalId,
          physicalId,
          resourceType,
          protectionEntry!,
          flip,
          context?.maskSecrets
        );
      }
      try {
        result = await this.deleteThroughCloudControl(
          logicalId,
          physicalId,
          resourceType,
          context,
          indeterminateGuard,
          flip,
          protectedEc2,
          properties
        );
      } catch (error) {
        this.warnGuardLeftOff(flip, error, site, logicalId, physicalId);
        throw error;
      }
    },
    compensation: {
      logicalId,
      physicalId,
      logger: this.logger,
      site,
      reEnable: () =>
        ec2Client !== undefined
          ? reEnableInstanceApiTermination(ec2Client, physicalId)
          : this.reEnableCcProtection(logicalId, physicalId, resourceType, protectionEntry!),
    },
  });
  return result;
}

/**
 * The Cloud Control (or, for a volume, EC2; for a record declaring a
 * forwarded write-only delete parameter, the service's own delete, #7514)
 * delete and its wait, after any `--remove-protection` flip has run.
 *
 * `flip` is the compensation record when a flip ran (issue #2204), else
 * `undefined`. Its `deleteAccepted` is decided PER ATTEMPT, unlike the SDK
 * adopters' latch: it is cleared once each `DeleteResource` is taken (the
 * send returned a request token), and set when
 * that attempt's delete may already be running ({@link ccDeleteMayHaveActed}:
 * an abandoned wait, a FAILED with an ambiguous handler code, or a conflict
 * after an earlier attempt that may have been deleting). Any other
 * FAILED delete leaves it unset, because that is the delete refusing — the
 * case the compensation exists for — and Cloud Control accepting the REQUEST
 * says nothing about whether the handler deleted anything. Per attempt,
 * because a re-dispatched delete issues a fresh `DeleteResource`: an earlier
 * attempt's abandoned wait must not stop a later, refused one from being
 * compensated. An attempt whose `DeleteResource` send itself fails starts no
 * delete, so it keeps the earlier attempt's latch. This is also why a Cloud
 * Control-routed instance does not
 * latch at the point its SDK twin does (the accepted `TerminateInstances`):
 * that call is the handler's.
 *
 * `protectedEc2` is set for an `AWS::EC2::Instance` under
 * `--remove-protection`: it enables the propagation-race retry, whose
 * re-flips go through its region-pinned client.
 */
export async function deleteThroughCloudControl(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  indeterminateGuard: IndeterminateGuard | undefined,
  flip: ProtectionFlipRecord | undefined,
  protectedEc2: ProtectedEc2Instance | undefined,
  properties: Record<string, unknown> | undefined
): Promise<void | ResourceDeleteResult> {
  // go-to-k/cdkd#8837: no delete starts past --resource-timeout.
  throwIfDeadlineExpired();
  // Issue #3455: resolved OUTSIDE the `try` below, so a region refusal can
  // never reach its already-deleted arm, which matches message substrings
  // that the interpolated logical id can contain.
  const volumeEc2Client =
    resourceType === 'AWS::EC2::Volume'
      ? await this.ec2ClientInCcRegion(resourceType, logicalId, physicalId)
      : undefined;
  // go-to-k/cdkd#7514: a recorded write-only delete parameter (Athena
  // `RecursiveDeleteOption`) that `DeleteResource` cannot carry is sent with
  // the service's own delete call instead. Decided from the record alone, so
  // a record without one makes no extra call; its region, like the volume
  // client's, is resolved outside the `try`. go-to-k/cdkd#8172: so is a type
  // whose delete handler needs the previous model (`model-dependent-deletes.ts`).
  const directDelete = directDeleteFor(resourceType, properties, context);
  const directRegion =
    directDelete !== undefined
      ? await directDeleteRegion(this.cloudControlClient, resourceType, logicalId, physicalId)
      : undefined;
  let directDeclined = false;

  const maxAttempts = protectedEc2 !== undefined ? TERMINATION_PROTECTION_MAX_ATTEMPTS : 1;
  // Whether an earlier attempt of this record may already be deleting (see
  // `ccDeleteMayHaveActed`), captured before each attempt can clear the latch.
  let priorMayBeDeleting = false;
  // go-to-k/cdkd#5975: when the first "has allocations" refusal started the
  // pool CIDR's release wait; one budget across every re-sent delete.
  let ipamReleaseWaitStartedAt: number | undefined;
  let ipamReleased = false;
  let ipamRechecks = 0;
  let stageDetached = false;
  let unsettledResends = 0;
  let falseNotFoundResends = 0;
  // go-to-k/cdkd#8837: Cloud Control took this attempt's delete request, so a
  // wait the deadline then stops leaves a delete that may still be running.
  let deleteSentThisAttempt = false;
  let lastAttemptError: unknown;
  for (let attempt = 1; ; attempt++) {
    deleteSentThisAttempt = false;
    // go-to-k/cdkd#8837: no new delete once the deadline has fired (a read
    // or wait since the last check may have crossed it). The refusal the
    // loop was retrying is what it reports. Outside the `try`, so no arm
    // below re-handles it.
    throwIfDeadlineExpired(lastAttemptError);
    try {
      // Issue #3455: an EBS volume is deleted with EC2 `DeleteVolume`, never
      // through the registry handler, which has been seen taking its own
      // snapshot and then hanging past the wait (`ec2-volume-delete.ts`).
      // The DELETE itself is inside this `try` on purpose (only AWS-authored
      // errors and the marked timeout leave it): `InvalidVolume.NotFound`
      // must reach the region-checked already-deleted arm below, as Cloud
      // Control's `NotFound` did.
      if (volumeEc2Client !== undefined) {
        await deleteEc2VolumeDirect(volumeEc2Client, physicalId, logicalId, {
          logger: this.logger,
          sleep: (ms) => this.sleep(ms),
          maxWaitMs: innerWaitCapMs(resourceType, 'DELETE', this.MAX_WAIT_TIME_MS),
          // The Cloud Control status poll's own grace and classifier, passed
          // in rather than re-derived so the two waits cannot drift apart.
          transientGraceMs: this.POLL_TRANSIENT_GRACE_MS,
          isTransientFailure: isTransientPollFailure,
        });
        this.logger.debug(`Deleted resource ${logicalId}`);
        return withIndeterminateGuard(undefined, indeterminateGuard);
      }
      // go-to-k/cdkd#7514: inside the `try`, so a service error takes the
      // ordinary wrap below. An already-gone resource answers success, which
      // the region pin above makes safe (`DirectDelete`).
      // go-to-k/cdkd#7515: `use-cloud-control` means a live read showed the
      // parameter does not apply (nothing was deleted), so the ordinary
      // delete below runs, and on a later attempt too.
      if (directDelete !== undefined && directRegion !== undefined && !directDeclined) {
        let outcome: void | 'use-cloud-control';
        try {
          outcome = await directDelete.run({
            region: directRegion,
            physicalId,
            properties,
            logger: this.logger,
          });
        } catch (error) {
          // go-to-k/cdkd#7515: a direct delete answers its resource's own
          // already-gone itself, so nothing it throws shows the resource
          // gone. A service's typed not-found can name something else:
          // Redshift Serverless refuses a final snapshot of a namespace with
          // no workgroup as `ResourceNotFoundException` (measured).
          throw markNotGone(error);
        }
        if (outcome === 'use-cloud-control') {
          directDeclined = true;
        } else {
          this.logger.debug(safeMsg`Deleted resource ${logicalId} with its direct delete`);
          return withIndeterminateGuard(undefined, indeterminateGuard);
        }
      }

      // Issue #2204: see this method's JSDoc.
      if (flip !== undefined) priorMayBeDeleting ||= flip.deleteAccepted;
      throwIfDeadlineExpired();
      // Start resource deletion
      const deleteResponse = await this.cloudControlClient.send(
        new DeleteResourceCommand({
          TypeName: resourceType,
          Identifier: physicalId,
        })
      );

      if (!deleteResponse.ProgressEvent?.RequestToken) {
        throw new ProvisioningError(
          `Failed to delete resource ${logicalId}: No request token received`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      // Issue #2204: a fresh delete is now running, so the latch is this
      // attempt's from here on. Cleared only HERE, once Cloud Control took
      // the request: an attempt whose send never got that far (a transport
      // outage, a throttle) must not erase that an earlier attempt may still
      // be deleting, or a later conflict with that delete would read as a
      // refusal and be compensated.
      // go-to-k/cdkd#8063: never after a re-sent `NotStabilized` delete. That
      // delete was accepted and may still be running, so a later refusal
      // (even one naming its DELETE_IN_PROGRESS) must not be compensated.
      if (flip !== undefined && unsettledResends === 0) flip.deleteAccepted = false;

      deleteSentThisAttempt = true;
      this.logger.debug(
        `Delete request submitted for ${logicalId}, token: ${deleteResponse.ProgressEvent.RequestToken}`
      );

      // Wait for deletion to complete
      await this.waitForOperation(
        deleteResponse.ProgressEvent.RequestToken,
        logicalId,
        'DELETE',
        resourceType
      );

      this.logger.debug(`Deleted resource ${logicalId}`);
      forgetUnsettledDeleteBudget(resourceType, physicalId);
      return withIndeterminateGuard(undefined, indeterminateGuard);
    } catch (error) {
      lastAttemptError = error;
      // Issue #2204: a delete that may already be running must not have its
      // guard put back. See this method's JSDoc.
      if (
        flip !== undefined &&
        (ccDeleteMayHaveActed(error, protectedEc2 !== undefined, priorMayBeDeleting) ||
          // go-to-k/cdkd#8837: the deadline stopped the wait on an accepted
          // delete with no verdict: it may still be deleting, so the guard
          // stays off. A terminal answer read after the deadline is not that.
          (deleteSentThisAttempt && isResourceDeadlineStop(error)))
      ) {
        flip.deleteAccepted = true;
      }
      // Treat a typed not-found as idempotent success for DELETE, but only
      // when the AWS client is operating against the same region the
      // resource was deployed to. A region mismatch must surface — otherwise a
      // destroy run with the wrong region would silently strip every resource
      // from state while leaving the actual AWS resources orphaned.
      //
      // TYPED signals only (issue #5225, `isCcDeleteGoneError`): the
      // handler's `ErrorCode: NotFound` (issue #1252), `DeleteResource`'s
      // `ResourceNotFoundException`, and the volume path's
      // `InvalidVolume.NotFound`. Message needles read a missing DEPENDENCY,
      // a `TypeNotFoundException` or a logical id such as `PageNotFound` as
      // gone. An ABANDONED wait (issue #3236) is refused through the SHARED
      // predicate, one of FOUR classifiers that must refuse it.
      const err = error as { name?: string; message?: string };
      if (!isMarkedNotGone(error) && isCcDeleteGoneError(error, volumeEc2Client !== undefined)) {
        // Through the SAME helper as the pre-flight above (issue #2301
        // review), not a second hand-rolled comparison. Two comparisons of
        // the same two values in one method, normalised differently, is a
        // disagreement waiting to be reached -- and it WAS reachable: this
        // arm compared raw, so a client region of `US-EAST-1` (which
        // `foldRegionOption` does not fold, because it only folds `--region`
        // / `AWS_REGION` / `AWS_DEFAULT_REGION` and not a profile's
        // `region = US-EAST-1`) passed the pre-flight and was then REFUSED
        // here against a state region of `us-east-1`. Sharing the helper
        // also means this refusal is marked non-retryable and gets the same
        // typed-refusal protection from the "already deleted" message
        // classifiers as the pre-flight one.
        await this.assertRecordedRegionAgainstClient(
          'not-found',
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        // go-to-k/cdkd#8713: a NotFound for a resource Cloud Control still reads.
        const notFound = await confirmDeleteNotFound.call(
          this,
          resourceType,
          logicalId,
          physicalId,
          falseNotFoundResends
        );
        if (notFound === 'resend') {
          falseNotFoundResends++;
          continue;
        }
        this.logger.debug(`Resource ${logicalId} already deleted (not found), treating as success`);
        // Still carries the guard: an unanswerable identity probe followed by
        // a `NotFound` delete is exactly the sequence a DENIED probe produces
        // when the name really does denote something elsewhere, so this is
        // the LAST place to drop the record.
        forgetUnsettledDeleteBudget(resourceType, physicalId);
        return withIndeterminateGuard(undefined, indeterminateGuard);
      }
      if (
        protectedEc2 !== undefined &&
        isTerminationProtectionPropagationError(err.message ?? '') &&
        attempt - unsettledResends - falseNotFoundResends < maxAttempts
      ) {
        this.logger.debug(
          `Cloud Control delete of ${logicalId} raced the DisableApiTermination flip-off (attempt ${attempt - unsettledResends - falseNotFoundResends}/${maxAttempts}); re-flipping and retrying`
        );
        await reDisableInstanceApiTermination(
          protectedEc2.client,
          physicalId,
          flip!,
          protectedEc2.observedOn,
          this.logger
        );
        // go-to-k/cdkd#8063: a `NotStabilized` re-send is not a race attempt.
        await deadlineRetrySleep(
          3000 * (attempt - unsettledResends - falseNotFoundResends),
          error,
          (ms) => this.sleep(ms)
        );
        continue;
      }
      // go-to-k/cdkd#5975: the pool refuses to deprovision this CIDR while a
      // VPC or subnet it allocated to is deleted but not yet RELEASED, which
      // AWS can take past the VPC's own 25-minute wait. Wait for those
      // allocations here and send the same delete again, as Terraform's pool
      // CIDR delete waits for them first. Any other holder fails now.
      if (resourceType === 'AWS::EC2::IPAMPoolCidr' && isCidrHasAllocationsRefusal(error)) {
        ipamReleaseWaitStartedAt ??= Date.now();
        const verdict = await awaitIpamPoolCidrRelease.call(
          this,
          logicalId,
          physicalId,
          resourceType,
          ipamPoolCidrReleaseBudgetMs(resourceType) - (Date.now() - ipamReleaseWaitStartedAt),
          ipamReleased,
          ipamRechecks < MAX_IPAM_RECHECKS
        );
        if (verdict === 'released') {
          ipamReleased = true;
          continue;
        }
        if (verdict === 'recheck') {
          ipamRechecks++;
          continue;
        }
      }
      // go-to-k/cdkd#7538: a stage of this stack still holding the
      // certificate as a kept removal is detached, then the delete re-sent.
      const stageRefusal =
        resourceType === 'AWS::ApiGateway::ClientCertificate'
          ? await clientCertificateRefusal(
              error,
              physicalId,
              this.cloudControlClient,
              stageDetached,
              this.logger
            )
          : undefined;
      if (stageRefusal === 'retry') {
        stageDetached = true;
        continue;
      }
      // go-to-k/cdkd#8063: the handler accepted the delete, then gave up
      // waiting for it (`isUnsettledDeleteFailure`); send it again.
      const unsettledRegion =
        isUnsettledDeleteFailure(error) && unsettledResends < UNSETTLED_DELETE_RESENDS
          ? await regionOrUndefined(this.cloudControlClient)
          : undefined;
      if (
        unsettledRegion !== undefined &&
        takeUnsettledDeleteResend(resourceType, physicalId, unsettledRegion)
      ) {
        unsettledResends++;
        this.logger.info(
          safeMsg`The delete of ${logicalId} was accepted but not confirmed (${err.message ?? ''}); ` +
            safeMsg`sending it again in ${UNSETTLED_DELETE_DELAY_MS / 1000}s (${unsettledResends}/${UNSETTLED_DELETE_RESENDS})`
        );
        const sleep = (ms: number): Promise<void> => this.sleep(ms);
        const what = `The re-sent delete of ${logicalId}`;
        if (await waitUnlessInterrupted(sleep, UNSETTLED_DELETE_DELAY_MS, what)) continue;
      }
      // Issue #5225: what this arm kept must not be dropped one level up by
      // the engine's or the destroy runner's substring classifiers.
      try {
        this.handleError(error, 'DELETE', resourceType, logicalId, physicalId);
      } catch (wrapped) {
        if (stageRefusal !== undefined && wrapped instanceof Error) {
          wrapped.message += ` ${stageRefusal.remedy}`;
        }
        throw markNotGoneOnNeedle(wrapped);
      }
    }
  }
}

/**
 * The EC2 client for a delete this provider issues through EC2 instead of
 * Cloud Control (issue #3455), and for a protected instance's
 * `DisableApiTermination` flip and its compensation (issue #2204), refused
 * unless it targets the SAME region as the Cloud Control client the region
 * pre-flight vetted.
 *
 * `getAwsClients()` is read at call time while `cloudControlClient` was
 * captured at construction, so the two are not the same object and could
 * name different regions. The comparison is load-bearing rather than
 * defensive: a volume id is region-scoped, so a wrong-region `DeleteVolume`
 * answers `InvalidVolume.NotFound`, which the caller's already-deleted arm
 * would take as success and drop the record of a live volume.
 */
export async function ec2ClientInCcRegion(
  this: CloudControlProvider,
  resourceType: string,
  logicalId: string,
  physicalId: string
): Promise<EC2Client> {
  const ec2 = getAwsClients().ec2;
  const resolve = async (client: { config: { region: () => Promise<string> } }) => {
    try {
      return canonicalizeRegion((await client.config.region())?.trim());
    } catch {
      return undefined;
    }
  };
  const ccRegion = await resolve(this.cloudControlClient);
  const ec2Region = await resolve(ec2);
  if (ccRegion === undefined || ccRegion === '' || ccRegion !== ec2Region) {
    throw markNonRetryable(
      new ProvisioningError(
        `Refusing to delete ${logicalId} (${resourceType}, ${physicalId}): the EC2 client ` +
          `targets region '${ec2Region ?? 'unknown'}' but the Cloud Control client targets ` +
          `'${ccRegion ?? 'unknown'}', so cdkd cannot show ` +
          (resourceType === 'AWS::EC2::Instance'
            ? `its DisableApiTermination flip would reach this instance. `
            : `the call would reach this ${resourceType === 'AWS::EC2::Volume' ? 'volume' : 'resource'}. `) +
          `Re-run with --region set to the stack's region.`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }
  return ec2;
}
