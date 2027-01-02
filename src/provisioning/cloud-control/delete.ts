import { withOwnStackRecords } from '../../deployment/stack-records-scope.js';
import {
  userDeleteTracked,
  trackCloudControlUserDelete,
  userDeleteRequestMayRun,
  withIamUserKeyLock,
} from '../iam-user-key-lock.js';
import { awaitRunningOperation, MAX_RUNNING_OPERATION_WAITS } from './running-operation.js';
import { CloudControlOperationFailedError } from './shared.js';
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
import { awaitTargetsDrained } from './lattice-draining-targets.js';
import { isReplaceMode } from '../providers/lakeformation-data-lake-settings/settings-merge.js';
import { withIndeterminateGuard } from '../../deployment/delete-outcome.js';
import { standaloneInlinePolicyHandedOff } from '../../deployment/inline-policy-claims.js';
import { holderShown, survivingHolderOfPhysicalId } from '../surviving-holders.js';
import { SG_EGRESS_TYPE } from '../sg-egress-holders.js';
import { readParentSlot } from './parent-slot.js';
import { childLeftToInlineParent } from '../inline-parent-child-delete.js';
import { withSnsClientInCcRegion } from './sns-topic-subscriptions.js';
import { safeMsg } from '../../utils/display-safe.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import type { DeleteContext } from '../region-check.js';
import { UNKNOWN_SETTINGS_SKIP_REASON } from './shared-data-lake-settings.js';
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
  isCcConflict,
  removeProtectionDelegateComparesIdentity,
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
import { stageReferentRefusal } from './apigw-stage-referent.js';
import { runCcDeleteAround, runCcPreDeleteStep } from './sdk-pre-delete-parity.js';
import { assertRecordedIdentityBeforeCcDelete } from './delete-identity.js';
import { CC_ROUTED_SDK_SNAPSHOT_TYPES, ccSdkHandOffAccepts } from '../final-snapshot.js';
import { ipamPoolCidrReleaseBudgetMs, MAX_IPAM_RECHECKS } from '../ipam-pool-cidr-release.js';
import { awaitIpamPoolCidrRelease, isCidrHasAllocationsRefusal } from './delete-ipam-release.js';
import { refusedBuiltInObjectType } from './customer-profiles-built-in-object-type.js';
import { stagingPropagationWait } from './staging-propagation-resend.js';
import { confirmDeleteNotFound } from './delete-false-not-found.js';
import {
  isResourceDeadlineStop,
  throwIfDeadlineExpired,
  deadlineRetrySleep,
} from '../../deployment/resource-deadline.js';
import { forgetSecretsWrittenThrough } from '../secret-written-versions.js';

/**
 * Types whose Cloud Control id equals the SDK physical id; not true in general (e.g. API Gateway
 * stage name).
 */
export const SAME_ID_ON_BOTH_ROUTES: ReadonlySet<string> = new Set([
  'AWS::EC2::Route',
  'AWS::EC2::SubnetRouteTableAssociation',
  'AWS::Glue::Job',
  'AWS::Glue::Trigger',
  'AWS::Logs::Delivery',
  'AWS::SNS::Subscription',
]);

export async function deleteImpl(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  assertNoUnmeasuredProtection(resourceType, properties);
  forgetSecretsWrittenThrough(resourceType, [physicalId, properties?.['SecretId']]);
  const mask = maskerOrIdentity(context?.maskSecrets);
  const idLog = new IdScrubLog(this.logger, mask, holdsSecretDerivedLeaf(properties, mask));
  idLog.addId(physicalId);
  const deleteInScope = () =>
    inIdLogScope(idLog, () =>
      this.deleteInIdLogScope(logicalId, physicalId, resourceType, properties, context)
    );
  // From the key listing to the handler's delete, no stack of this run may create a key.
  const result = await (resourceType === 'AWS::IAM::User'
    ? // Noted under the lock, so no key create of this run can slip in before it.
      withIamUserKeyLock(physicalId, () => trackCloudControlUserDelete(physicalId, deleteInScope))
    : deleteInScope());
  // A guard or skip reason can name the id, and it is both printed and persisted.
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

  // DeleteResource cannot take a final snapshot: fail closed unless an SDK provider hand-off
  // accepts it, or data is silently lost.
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

  // Check the region before any delete: the same name often exists in the client's region, so a
  // wrong-region delete succeeds.
  await this.assertRecordedRegionAgainstClient(
    'pre-delete',
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId
  );

  // Skip if another resource of this deploy already wrote this (principal, policy name): deleting
  // would strip its live grant.
  if (
    standaloneInlinePolicyHandedOff(
      resourceType,
      properties,
      context?.inlinePolicyClaimed,
      physicalId
    )
  ) {
    // Log the logical id only: a policy or principal name can be secret-derived.
    this.logger.info(
      `  ${logicalId}: not deleting its inline policy, which another resource of this deploy now holds under the same name`
    );
    return;
  }

  // A Cloud Control create can return an existing identifier's object, so another surviving record
  // may name this same resource.
  const holder = survivingHolderOfPhysicalId(
    resourceType,
    logicalId,
    physicalId,
    (record) => record.provisionedBy === 'cc-api' || SAME_ID_ON_BOTH_ROUTES.has(resourceType)
  );
  if (holder !== undefined) {
    // Logical ids only: the identifier can spell a secret-derived name.
    this.logger.info(
      safeMsg`  ${logicalId}: ${holderShown(holder[0])} names the same resource, so it was left in place`
    );
    return { outcome: 'deleted', handedOver: true, stillRecorded: true };
  }
  if (resourceType === SG_EGRESS_TYPE) {
    const {
      UNKNOWN_EGRESS_HOLDER_SKIP_REASON,
      survivingEgressRuleHolder,
      unknownEgressHolderWarning,
    } = await import('./sg-default-egress.js');
    const survivor = await survivingEgressRuleHolder(this, logicalId, physicalId, properties);
    if (survivor?.verdict === 'unknown') {
      this.logger.warn(
        unknownEgressHolderWarning(logicalId, physicalId, survivor.holder, properties, context)
      );
      return { outcome: 'skipped', reason: UNKNOWN_EGRESS_HOLDER_SKIP_REASON };
    }
    if (survivor !== undefined) {
      this.logger.info(
        safeMsg`  ${logicalId}: ${holderShown(survivor.holder)} declares the same egress rule, so it was left in place`
      );
      return;
    }
  }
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

  const handedOver = await childLeftToInlineParent(
    {
      resourceType,
      logicalId,
      physicalId,
      clients: {
        ec2: () => this.ec2ClientInCcRegion(resourceType, logicalId, physicalId),
        sns: (use) => withSnsClientInCcRegion(this, use),
      },
      logger: this.logger,
    },
    properties,
    context?.recreatedAs
  );
  if (handedOver !== undefined) return handedOver;

  // Must precede every mutating step below. Every later return must carry this verdict
  // (withIndeterminateGuard).
  const indeterminateGuard = await this.confirmDeleteTargetIdentity(
    logicalId,
    resourceType,
    physicalId,
    context
  );

  // Cloud Control cannot force-delete a protected ASG or lift its instances' termination
  // protection.
  if (ccDeleteHandsOff('asg', resourceType, context)) {
    this.logger.debug(
      `Delegating protected AutoScalingGroup ${logicalId} delete to the SDK ASGProvider (Cloud Control cannot force-delete a protected ASG)`
    );
    const { ASGProvider } = await import('../providers/asg-provider.js');
    // Propagate the delegate's verdict: 'skipped' is not deleted. Look it up after the await so
    // concurrent deletes share one delegate.
    const delegateRegion = ambientRegion();
    let asgProvider = this.asgDeleteDelegates.get(delegateRegion);
    if (asgProvider === undefined) {
      asgProvider = new ASGProvider();
      this.asgDeleteDelegates.set(delegateRegion, asgProvider);
    }
    return withIndeterminateGuard(
      await asgProvider.delete(logicalId, physicalId, resourceType, properties, context),
      indeterminateGuard
    );
  }

  // Cloud Control's handler deletes every access key of the user: a user that may hold one goes to
  // the SDK delete, which keeps a key a cdkd state records.
  if (ccDeleteHandsOff('iam-user', resourceType, context)) {
    const { IAMUserGroupProvider } = await import('../providers/iam-user-group-provider.js');
    const users = new IAMUserGroupProvider();
    try {
      if (await users.mayHoldAccessKeys(physicalId)) {
        return withIndeterminateGuard(
          await users.delete(logicalId, physicalId, resourceType, properties, context),
          indeterminateGuard
        );
      }
    } finally {
      users.forgetKeyListing(physicalId);
    }
  }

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

  if (
    ccDeleteHandsOff('shared-data-lake-settings', resourceType, context) &&
    !isReplaceMode(properties)
  ) {
    if (properties === undefined) {
      return { outcome: 'skipped', reason: UNKNOWN_SETTINGS_SKIP_REASON };
    }
    const { LakeFormationDataLakeSettingsProvider } =
      await import('../providers/lakeformation-data-lake-settings-provider.js');
    return withIndeterminateGuard(
      await new LakeFormationDataLakeSettingsProvider().delete(
        logicalId,
        physicalId,
        resourceType,
        properties,
        context
      ),
      indeterminateGuard
    );
  }

  return withOwnStackRecords(() =>
    deleteUnheld.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      context,
      indeterminateGuard
    )
  );
}

/** The delete once no other record holds the resource. */
async function deleteUnheld(
  this: CloudControlProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown> | undefined,
  context: DeleteContext | undefined,
  indeterminateGuard: Awaited<ReturnType<CloudControlProvider['confirmDeleteTargetIdentity']>>
): Promise<void | ResourceDeleteResult> {
  // Every path from here compares the recorded id before its first write.
  const comparedByDelegate = removeProtectionDelegateComparesIdentity(resourceType, context);
  if (!comparedByDelegate) {
    await assertRecordedIdentityBeforeCcDelete.call(
      this,
      logicalId,
      resourceType,
      physicalId,
      context
    );
  }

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

  // DeleteResource leaves an unwanted RDS/Neptune snapshot, except for read replicas and cluster
  // members. Cache/DocDB hand off only for a final snapshot.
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
    // With DeleteAutomatedBackups false, RDSProvider must detach from the global cluster; the
    // Cloud Control handler removes the backups.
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

  // DeleteResource cannot clear DisableApiTermination; the modify lags the delete's read, hence
  // the retries.
  const isProtectedEc2Instance =
    context?.removeProtection === true && resourceType === 'AWS::EC2::Instance';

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

  // No delegate took it.
  if (comparedByDelegate) {
    await assertRecordedIdentityBeforeCcDelete.call(
      this,
      logicalId,
      resourceType,
      physicalId,
      context
    );
  }

  const protectionEntry =
    context?.removeProtection === true ? ccProtectionProperty(resourceType) : undefined;

  await runCcPreDeleteStep(this, resourceType, logicalId, physicalId);
  const swept = await this.unsubscribeBeforeCcTopicDelete(resourceType, logicalId, physicalId, properties, context); // prettier-ignore
  if (!isProtectedEc2Instance && protectionEntry === undefined) {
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

  const ec2Client = isProtectedEc2Instance
    ? await this.ec2ClientInCcRegion(resourceType, logicalId, physicalId)
    : undefined;
  // Fall back to the client's region so a pasted command never uses the operator's default region.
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
      throwIfDeadlineExpired();
      let protectedEc2: ProtectedEc2Instance | undefined;
      let earlier: 'waited' | 'deleted' | undefined;
      const confirmIdentity = (): Promise<void> =>
        assertRecordedIdentityBeforeCcDelete.call(
          this,
          logicalId,
          resourceType,
          physicalId,
          context
        );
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
        // Flip unconditionally: recorded properties can be stale against an out-of-band change.
        earlier = await this.observeThenDisableCcProtection(
          logicalId,
          physicalId,
          resourceType,
          protectionEntry!,
          flip,
          context?.maskSecrets,
          confirmIdentity
        );
      }
      try {
        if (earlier === 'deleted') {
          result = withIndeterminateGuard(undefined, indeterminateGuard);
          return;
        }
        if (earlier === 'waited') await confirmIdentity();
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
 * flip.deleteAccepted is decided per attempt: set only when that delete may be running, so a plain
 * refusal is still compensated.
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
  throwIfDeadlineExpired();
  // Resolved outside the try so a region refusal never reaches its already-deleted arm.
  const volumeEc2Client =
    resourceType === 'AWS::EC2::Volume'
      ? await this.ec2ClientInCcRegion(resourceType, logicalId, physicalId)
      : undefined;
  // DeleteResource cannot carry write-only delete parameters, so these use the service's own
  // delete call.
  const directDelete = directDeleteFor(resourceType, properties, context);
  const directRegion =
    directDelete !== undefined
      ? await directDeleteRegion(this.cloudControlClient, resourceType, logicalId, physicalId)
      : undefined;
  let directDeclined = false;

  const maxAttempts = protectedEc2 !== undefined ? TERMINATION_PROTECTION_MAX_ATTEMPTS : 1;
  let priorMayBeDeleting = false;
  let ipamReleaseWaitStartedAt: number | undefined;
  let ipamReleased = false;
  let ipamRechecks = 0;
  let stageDetached = false;
  const waitedForStaging = stagingPropagationWait(
    resourceType,
    logicalId,
    (ms) => this.sleep(ms),
    (message) => this.logger.info(message)
  );
  let unsettledResends = 0;
  let falseNotFoundResends = 0;
  let runningOperationWaits = 0;
  let deleteSentThisAttempt = false;
  let lastAttemptError: unknown;
  for (let attempt = 1; ; attempt++) {
    deleteSentThisAttempt = false;
    const ownAttempts = (): number =>
      attempt - unsettledResends - falseNotFoundResends - runningOperationWaits;
    // Kept outside the try so no catch arm re-handles the deadline error.
    throwIfDeadlineExpired(lastAttemptError);
    await awaitTargetsDrained(
      resourceType,
      logicalId,
      {
        physicalId,
        region: () => this.cloudControlClient.config.region(),
        debug: (message) => this.logger.debug(message),
        info: (message) => this.logger.info(message),
      },
      (ms) => this.sleep(ms)
    );
    // The wait before a re-send leaves time for another one to take the name.
    if (unsettledResends + falseNotFoundResends + runningOperationWaits > 0) {
      await assertRecordedIdentityBeforeCcDelete.call(
        this,
        logicalId,
        resourceType,
        physicalId,
        context
      );
    }
    try {
      // EBS volumes use EC2 DeleteVolume: the registry handler can snapshot and hang. Keep inside
      // the try so NotFound reaches the arm below.
      if (volumeEc2Client !== undefined) {
        await deleteEc2VolumeDirect(volumeEc2Client, physicalId, logicalId, {
          logger: this.logger,
          sleep: (ms) => this.sleep(ms),
          maxWaitMs: innerWaitCapMs(resourceType, 'DELETE', this.MAX_WAIT_TIME_MS),
          transientGraceMs: this.POLL_TRANSIENT_GRACE_MS,
          isTransientFailure: isTransientPollFailure,
        });
        this.logger.debug(`Deleted resource ${logicalId}`);
        return withIndeterminateGuard(undefined, indeterminateGuard);
      }
      if (directDelete !== undefined && directRegion !== undefined && !directDeclined) {
        let outcome: void | 'use-cloud-control';
        try {
          outcome = await directDelete.run({
            region: directRegion,
            physicalId,
            properties,
            logger: this.logger,
            mask: maskerOrIdentity(context?.maskSecrets),
          });
        } catch (error) {
          // A direct delete handles already-gone itself: a typed not-found it throws can name
          // something else, so never treat it as gone.
          throw markNotGone(error);
        }
        if (outcome === 'use-cloud-control') {
          directDeclined = true;
        } else {
          this.logger.debug(safeMsg`Deleted resource ${logicalId} with its direct delete`);
          return withIndeterminateGuard(undefined, indeterminateGuard);
        }
      }

      if (flip !== undefined) priorMayBeDeleting ||= flip.deleteAccepted;
      throwIfDeadlineExpired();
      if (resourceType === 'AWS::IAM::User' && !userDeleteTracked(physicalId)) {
        // Untracked, a key create of this run could race the delete unnoted.
        throw markNonRetryable(
          new Error(
            safeMsg`cdkd refused to send the Cloud Control delete of IAM user ${logicalId}: it ran outside the lock that keeps this run's access key creates of the user off it. Nothing was deleted.`
          )
        );
      }
      const mayRunBefore = userDeleteRequestMayRun();
      const deleteResponse = await this.cloudControlClient
        .send(
          new DeleteResourceCommand({
            TypeName: resourceType,
            Identifier: physicalId,
          })
        )
        .catch((error: unknown) => {
          if (deleteRequestRefused(error)) userDeleteRequestMayRun(mayRunBefore);
          throw error;
        });

      if (!deleteResponse.ProgressEvent?.RequestToken) {
        throw new ProvisioningError(
          `Failed to delete resource ${logicalId}: No request token received`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      // Clear only after Cloud Control accepted the request, and never on a NotStabilized re-send:
      // the earlier delete may still be running.
      if (flip !== undefined && unsettledResends === 0) flip.deleteAccepted = false;

      deleteSentThisAttempt = true;
      this.logger.debug(
        `Delete request submitted for ${logicalId}, token: ${deleteResponse.ProgressEvent.RequestToken}`
      );

      await this.waitForOperation(
        deleteResponse.ProgressEvent.RequestToken,
        logicalId,
        'DELETE',
        resourceType
      );

      userDeleteRequestMayRun(false);
      this.logger.debug(`Deleted resource ${logicalId}`);
      forgetUnsettledDeleteBudget(resourceType, physicalId);
      return withIndeterminateGuard(undefined, indeterminateGuard);
    } catch (error) {
      lastAttemptError = error;
      if (deleteRequestEnded(error)) userDeleteRequestMayRun(false);
      if (
        flip !== undefined &&
        (ccDeleteMayHaveActed(error, protectedEc2 !== undefined, priorMayBeDeleting) ||
          (deleteSentThisAttempt && isResourceDeadlineStop(error)))
      ) {
        flip.deleteAccepted = true;
      }
      // Typed not-found signals only (message text can mean a missing dependency), and only when
      // the client region matches the record's.
      const err = error as { name?: string; message?: string };
      if (!isMarkedNotGone(error) && isCcDeleteGoneError(error, volumeEc2Client !== undefined)) {
        await this.assertRecordedRegionAgainstClient(
          'not-found',
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        const notFound = await confirmDeleteNotFound.call(
          this,
          resourceType,
          logicalId,
          physicalId,
          falseNotFoundResends,
          refusedBuiltInObjectType(resourceType, physicalId, error),
          error
        );
        if (notFound === 'resend') {
          falseNotFoundResends++;
          continue;
        }
        this.logger.debug(`Resource ${logicalId} already deleted (not found), treating as success`);
        forgetUnsettledDeleteBudget(resourceType, physicalId);
        return withIndeterminateGuard(undefined, indeterminateGuard);
      }
      if (
        protectedEc2 !== undefined &&
        isTerminationProtectionPropagationError(err.message ?? '') &&
        ownAttempts() < maxAttempts
      ) {
        this.logger.debug(
          `Cloud Control delete of ${logicalId} raced the DisableApiTermination flip-off (attempt ${ownAttempts()}/${maxAttempts}); re-flipping and retrying`
        );
        await reDisableInstanceApiTermination(
          protectedEc2.client,
          physicalId,
          flip!,
          protectedEc2.observedOn,
          this.logger
        );
        await deadlineRetrySleep(3000 * ownAttempts(), error, (ms) => this.sleep(ms));
        continue;
      }
      // The IPAM pool refuses until deleted VPCs/subnets release their allocations, which can lag;
      // wait, then re-send.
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
      if (!deleteSentThisAttempt && runningOperationWaits < MAX_RUNNING_OPERATION_WAITS) {
        const target = { logicalId, resourceType, operation: 'DELETE' } as const;
        const outcome = await awaitRunningOperation(this, error, target);
        if (outcome === 'deleted') return withIndeterminateGuard(undefined, indeterminateGuard);
        if (outcome === 'ended') {
          runningOperationWaits++;
          continue;
        }
      }
      if (await waitedForStaging(error)) continue;
      const stageRefusal = await stageReferentRefusal(
        resourceType,
        error,
        physicalId,
        this.cloudControlClient,
        stageDetached,
        this.logger,
        {
          stackDestroy: context?.stackDestroy === true,
          maskSecrets: maskerOrIdentity(context?.maskSecrets),
        }
      );
      if (stageRefusal === 'retry') {
        stageDetached = true;
        continue;
      }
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
      // Wrapped so the engine's and destroy runner's substring classifiers do not treat this
      // failure as already gone.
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
 * Must match the Cloud Control region: a wrong-region DeleteVolume answers NotFound, which reads
 * as deleted.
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

/**
 * Cloud Control refused the DeleteResource call's only attempt: no request of it runs. An SDK
 * retry's refusal can follow an accepted attempt whose response was lost.
 */
function deleteRequestRefused(error: unknown): boolean {
  const meta = (error as { $metadata?: { httpStatusCode?: unknown; attempts?: unknown } } | null)
    ?.$metadata;
  const status = meta?.httpStatusCode;
  return (
    meta?.attempts === 1 &&
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    !isCcConflict(error)
  );
}

/** The polled request reached FAILED or CANCEL_COMPLETE; a conflict names another one still running. */
function deleteRequestEnded(error: unknown): boolean {
  if ((error as { ccOperationCancelled?: unknown } | null)?.ccOperationCancelled === true) {
    return true;
  }
  return (
    error instanceof CloudControlOperationFailedError &&
    error.ccOperation === 'DELETE' &&
    !isCcConflict(error)
  );
}
