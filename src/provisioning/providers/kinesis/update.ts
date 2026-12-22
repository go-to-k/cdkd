import type { KinesisStreamProvider } from '../kinesis-provider.js';
import {
  DescribeStreamSummaryCommand,
  UpdateStreamModeCommand,
  UpdateShardCountCommand,
  UpdateMaxRecordSizeCommand,
  UpdateStreamRecordDistributionStrategyCommand,
  EnableEnhancedMonitoringCommand,
  DisableEnhancedMonitoringCommand,
  AddTagsToStreamCommand,
  RemoveTagsFromStreamCommand,
  IncreaseStreamRetentionPeriodCommand,
  DecreaseStreamRetentionPeriodCommand,
  StartStreamEncryptionCommand,
  StopStreamEncryptionCommand,
  type EncryptionType,
  type MetricsName,
  type RecordDistributionStrategy,
} from '@aws-sdk/client-kinesis';
import { restoredShardLevelMetrics } from './metrics-restore.js';
import { absentRetentionTarget } from './retention-restore.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { readConfigString } from '../../config-shape.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { runSwap } from '../../../deployment/resource-deadline.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { streamAttributes } from './attributes.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import {
  isKmsEncryption,
  expandShardLevelMetrics,
  readShardLevelMetrics,
  previousMetricNames,
  DEFAULT_MAX_RECORD_SIZE_KIB,
  readMaxRecordSize,
  readRetentionHours,
  comparableRecordSize,
  DEFAULT_RECORD_DISTRIBUTION_STRATEGY,
  readDistributionStrategy,
  declaredStreamMode,
  SHARD_COUNT_EXPECTED,
} from './shared.js';

/**
 * Update a Kinesis stream
 *
 * Supports switching StreamMode (PROVISIONED <-> ON_DEMAND, via
 * UpdateStreamMode), updating ShardCount for PROVISIONED mode streams,
 * RetentionPeriodHours, StreamEncryption, and Tags. Name changes require
 * replacement (handled by the deployment layer).
 */
export async function update(
  this: KinesisStreamProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  // Issue #2178: the update path reaches the same two readers, so it needs
  // the same sink. Absent means unmasked (the back-compatible default the
  // SecretMaskingContext contract mandates). Same TIER A scope note as
  // `create()` above.
  const mask = maskerOrIdentity(context?.maskSecrets);
  const warn = (message: string): void => this.logger.warn(mask(message));

  this.logger.debug(`Updating Kinesis stream ${logicalId}: ${physicalId}`);
  // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  // go-to-k/cdkd#1710: the desired retention is read as create() reads it,
  // before any call — a non-numeric value would otherwise reach the retention
  // API mid-update. A state replay keeps the stream's retention instead of
  // refusing the restore. The PREVIOUS side comes from state: an unusable
  // one reads as unknown (the live value is read, go-to-k/cdkd#7563), never
  // refused (issue #1471's rule).
  const desiredRetention = readRetentionHours(properties['RetentionPeriodHours'], mask);
  if (desiredRetention.kind === 'unusable' && context?.replayingState !== true) {
    throw new ProvisioningError(desiredRetention.reason, resourceType, logicalId, physicalId);
  }
  if (desiredRetention.kind === 'unusable') {
    warn(
      `${desiredRetention.reason}. Replaying a state record, so the retention period of ` +
        `${physicalId} is left as it is rather than refusing the restore`
    );
  }
  // Before each call that changes the stream: a failure from there on leaves
  // the key unsettled for the next deploy to converge.
  const markUnsettled = (key: string): void => context?.markUnsettled?.(key);
  const previousRetention = readRetentionHours(previousProperties['RetentionPeriodHours'], mask);

  // go-to-k/cdkd#7538: a template that removes ShardCount from a PROVISIONED
  // stream fails on CloudFormation, before any change ("ShardCount is
  // expected when StreamMode=PROVISIONED", measured with StreamModeDetails
  // declared and absent; the stream kept its shards). The `?? 1` below would
  // instead reshard it to one shard, so the template path refuses it before
  // any call. A state replay (rollback revert, `drift --revert`) cannot edit
  // its bag and keeps converging as before; a record that never declared
  // ShardCount is not a removal, so it is left as it was. A malformed
  // StreamModeDetails is left to the shape guard below.
  // go-to-k/cdkd#7619: a switch from ON_DEMAND to PROVISIONED without
  // ShardCount fails the same way (measured with StreamModeDetails declared
  // PROVISIONED and with it removed; the stream stayed ON_DEMAND), where the
  // `?? 1` below would provision one shard. That record never declared
  // ShardCount, so the switch is refused on its own.
  const desiredProvisioned = declaredStreamMode(properties['StreamModeDetails']) === 'PROVISIONED';
  const switchesFromOnDemand =
    declaredStreamMode(previousProperties['StreamModeDetails']) === 'ON_DEMAND';
  if (
    desiredProvisioned &&
    properties['ShardCount'] == null &&
    (previousProperties['ShardCount'] != null || switchesFromOnDemand) &&
    context?.replayingState !== true &&
    context?.desiredFromAwsReadback !== true
  ) {
    const change = switchesFromOnDemand
      ? 'switches the stream mode from ON_DEMAND to PROVISIONED without ShardCount'
      : 'removes ShardCount while the stream mode is PROVISIONED';
    const remedy = switchesFromOnDemand
      ? 'declare ShardCount, or keep StreamModeDetails.StreamMode ON_DEMAND'
      : 'declare ShardCount, or set StreamModeDetails.StreamMode to ON_DEMAND';
    // cfn-verdict: kinesis-update-provisioned-without-shardcount (dated in scripts/cfn-verdicts.ts, #8006)
    throw markNonRetryable(
      new ProvisioningError(
        `Kinesis stream ${logicalId}: the template ${change}, which CloudFormation refuses ` +
          `(${SHARD_COUNT_EXPECTED}). Nothing was changed; ${remedy}`,
        resourceType,
        logicalId,
        physicalId
      )
    );
  }

  try {
    const streamModeDetails = properties['StreamModeDetails'] as
      | Record<string, unknown>
      | undefined;
    const streamMode = readConfigString(
      streamModeDetails,
      'StreamMode',
      'PROVISIONED',
      'AWS::Kinesis::Stream StreamModeDetails'
    );
    // Deliberately NOT routed through `readConfigString` (issue #1471): the
    // PREVIOUS side comes from cdkd state, not the user's template. Refusing
    // a malformed value recorded there by an older binary would make the
    // stack permanently undeployable — editing the template would not help,
    // because the previous side stays malformed until a deploy succeeds. The
    // desired side above is guarded, which is what stops the silent default.
    const oldStreamMode =
      ((previousProperties['StreamModeDetails'] as Record<string, unknown> | undefined)?.[
        'StreamMode'
      ] as string) || 'PROVISIONED';

    // Switch StreamMode FIRST (PROVISIONED <-> ON_DEMAND). In CFn,
    // StreamModeDetails is "Update requires: No interruption", applied via
    // UpdateStreamMode. cdkd previously had no UpdateStreamMode call, so a
    // mode switch was silently dropped — the deploy reported success while
    // AWS kept the old mode and state recorded the new one (and the next
    // diff saw no change, so it could never self-heal). Doing it before any
    // ShardCount work means ON_DEMAND -> PROVISIONED lands in provisioned
    // mode before the (invalid-on-on-demand) UpdateShardCount runs, and
    // PROVISIONED -> ON_DEMAND skips the ShardCount path entirely.
    const modeChanged = oldStreamMode !== streamMode;
    if (modeChanged) {
      const streamArn = await this.resolveStreamArn(physicalId);
      this.logger.debug(
        `Switching stream mode for ${physicalId}: from ${oldStreamMode} to ${streamMode}`
      );
      markUnsettled('StreamModeDetails');
      await this.getClient().send(
        new UpdateStreamModeCommand({
          StreamARN: streamArn,
          StreamModeDetails: {
            StreamMode: streamMode as 'PROVISIONED' | 'ON_DEMAND',
          },
        })
      );
      await this.waitForStreamActive(physicalId);
    }

    // Update ShardCount if changed (only for PROVISIONED mode).
    if (streamMode === 'PROVISIONED') {
      const newShardCount = Number(properties['ShardCount'] ?? 1);
      // When we just switched INTO provisioned mode from on-demand, AWS
      // assigns a shard count based on the prior on-demand throughput and
      // previousProperties carries no ShardCount, so read the live count to
      // know the real base to reconcile against.
      // go-to-k/cdkd#5487: an unsettled mode switch may have moved the shards
      // whatever the two modes now say, so the live count is compared.
      const oldShardCount =
        modeChanged || context?.unsettledProperties?.has('StreamModeDetails') === true
          ? await this.getOpenShardCount(physicalId)
          : Number(previousProperties['ShardCount'] ?? 1);

      if (newShardCount !== oldShardCount) {
        this.logger.debug(
          `Updating shard count for ${physicalId}: from ${oldShardCount} to ${newShardCount}`
        );

        markUnsettled('ShardCount');
        await this.getClient().send(
          new UpdateShardCountCommand({
            StreamName: physicalId,
            TargetShardCount: newShardCount,
            ScalingType: 'UNIFORM_SCALING',
          })
        );

        // Wait for stream to become ACTIVE after resharding
        await this.waitForStreamActive(physicalId);
      }
    }

    // Update RetentionPeriodHours if changed. An ABSENT desired side is a
    // template REMOVAL, which sends nothing: CloudFormation keeps the live
    // retention (go-to-k/cdkd#7538, measured: 48 stayed 48, no
    // DecreaseStreamRetentionPeriod call). A `cdkd drift --revert` takes that
    // arm too: its desired bag overlays the baseline onto the live readback,
    // which always emits the retention. Only a rollback revert
    // (`replayingState`) converges an absent side, to the retention AWS
    // reported after the restored record's deploy, and a template-path update
    // finding the key UNSETTLED (go-to-k/cdkd#5487) converges it to the
    // current record's pre-deploy reading (`retention-restore.ts`).
    const effectiveNewRetention: number | undefined =
      desiredRetention.kind === 'usable'
        ? (desiredRetention.hours ?? 24)
        : desiredRetention.kind === 'absent'
          ? absentRetentionTarget(context, previousRetention.kind === 'usable', warn, physicalId)
          : undefined;
    // go-to-k/cdkd#7563: a record without a usable retention says nothing
    // about what AWS holds (a kept removal leaves the live 48 behind), so a
    // declared value is compared against the LIVE retention, never a guessed
    // 24 — that guess skipped a re-declared 24 and left 48 live, where
    // CloudFormation sends DecreaseStreamRetentionPeriod (A/B, us-east-1:
    // 48 -> removed, 48 kept -> declared 24 -> 24). One read, only when the
    // template declares a retention the record lacks.
    //
    // A rollback revert over such a record sends nothing: the failed deploy
    // REMOVED the retention, which sent nothing, so AWS still holds what it
    // held before that deploy. Converging to the restored record's value
    // there could lower a retention raised out of band and delete records.
    // An UNSETTLED key is cdkd's own unfinished change, so it still converges.
    const recordedRetention =
      previousRetention.kind === 'usable' ? previousRetention.hours : undefined;
    const revertOverRemoval =
      context?.replayingState === true &&
      recordedRetention === undefined &&
      context.unsettledProperties?.has('RetentionPeriodHours') !== true;
    const effectiveOldRetention =
      effectiveNewRetention === undefined || revertOverRemoval
        ? undefined
        : (recordedRetention ?? (await this.readLiveRetentionHours(physicalId)));
    if (
      effectiveNewRetention !== undefined &&
      effectiveOldRetention !== undefined &&
      effectiveNewRetention !== effectiveOldRetention
    ) {
      this.logger.debug(
        `Updating retention period for ${physicalId}: from ${effectiveOldRetention} to ${effectiveNewRetention}`
      );
      markUnsettled('RetentionPeriodHours');
      if (effectiveNewRetention > effectiveOldRetention) {
        await this.getClient().send(
          new IncreaseStreamRetentionPeriodCommand({
            StreamName: physicalId,
            RetentionPeriodHours: effectiveNewRetention,
          })
        );
      } else {
        await this.getClient().send(
          new DecreaseStreamRetentionPeriodCommand({
            StreamName: physicalId,
            RetentionPeriodHours: effectiveNewRetention,
          })
        );
      }
      await this.waitForStreamActive(physicalId);
    }

    // Apply tag diff. Kinesis uses AddTagsToStream (map shape) and
    // RemoveTagsFromStream (TagKeys list).
    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      {
        forceUpsert: context?.unsettledProperties?.has('Tags') === true,
        beforeWrite: () => markUnsettled('Tags'),
        afterAdded: (keys) => {
          if (keys.length > 0) context?.markAttempted?.('Tags', keys);
        },
      }
    );

    // Update StreamEncryption if changed.
    //
    // Class 1/2 sanitize: `readCurrentState` always-emits
    // `StreamEncryption: { EncryptionType: 'NONE' }` on unencrypted
    // streams for drift detection. Treat the NONE placeholder as
    // "no encryption" — it is NOT a valid input to either
    // `StartStreamEncryption` (KMS-only) or `StopStreamEncryption`
    // (encryption-removal). Only call:
    //  - StopStreamEncryption when previous WAS KMS-encrypted.
    //  - StartStreamEncryption when desired IS KMS-encrypted.
    //
    // Without this, a `cdkd drift --revert` round-trip on a stream
    // that has never been KMS-encrypted would push `EncryptionType=NONE`
    // back through the API and AWS rejects with a ValidationException.
    const newEncryption = properties['StreamEncryption'] as Record<string, unknown> | undefined;
    const oldEncryption = previousProperties['StreamEncryption'] as
      | Record<string, unknown>
      | undefined;
    const oldIsKms = isKmsEncryption(oldEncryption);
    const newIsKms = isKmsEncryption(newEncryption);
    const oldKeyId = oldIsKms ? (oldEncryption!['KeyId'] as string | undefined) : undefined;
    const newKeyId = newIsKms ? (newEncryption!['KeyId'] as string | undefined) : undefined;
    if (oldIsKms !== newIsKms || (oldIsKms && newIsKms && oldKeyId !== newKeyId)) {
      markUnsettled('StreamEncryption');
      // Remove old encryption only when it WAS KMS-encrypted. A removed
      // StreamEncryption takes this arm: CloudFormation resets it too, to
      // NONE (measured, #7506).
      const stop = (): Promise<unknown> =>
        this.getClient().send(
          new StopStreamEncryptionCommand({
            StreamName: physicalId,
            EncryptionType: 'KMS' as EncryptionType,
            KeyId: oldKeyId,
          })
        );
      // Apply new encryption only when it IS KMS-encrypted.
      const start = (keyId: string | undefined): Promise<unknown> =>
        this.getClient().send(
          new StartStreamEncryptionCommand({
            StreamName: physicalId,
            EncryptionType: 'KMS' as EncryptionType,
            KeyId: keyId,
          })
        );
      if (oldIsKms && newIsKms) {
        // go-to-k/cdkd#8837: a key change stops the old key's encryption and
        // starts the new one's; the stream is unencrypted in between, so the
        // start always follows a stop that went out, and a new key Kinesis
        // refuses gives the stream its old key back. The wait confirming the
        // start is the swap's caller's.
        await runSwap({
          what: `Kinesis stream ${physicalId} encryption key change`,
          first: async (accepted) => {
            await stop();
            accepted();
          },
          second: async () => {
            await this.waitForStreamActive(physicalId);
            await start(newKeyId);
          },
          recover: async () => {
            try {
              await this.waitForStreamActive(physicalId);
              await start(oldKeyId);
              warn(
                `Kinesis stream ${physicalId}: the key change did not complete (starting encryption with the new key failed, or the deploy was interrupted before it); cdkd started it again with the old key`
              );
            } catch {
              warn(
                `Kinesis stream ${physicalId} is left UNENCRYPTED: the key change did not complete (starting encryption with the new key failed, or the deploy was interrupted before it), and starting it with the old key failed too; re-run the deploy`
              );
            }
          },
        });
        await this.waitForStreamActive(physicalId);
      } else if (oldIsKms) {
        await stop();
        await this.waitForStreamActive(physicalId);
      } else {
        await start(newKeyId);
        await this.waitForStreamActive(physicalId);
      }
    }

    // Update MaxRecordSizeInKiB if changed. `UpdateMaxRecordSize` is one of
    // the Kinesis APIs that takes a StreamARN and has no StreamName member,
    // so it needs the same ARN resolution UpdateStreamMode does.
    // Both sides reduced through the SAME helper, so a state record holding
    // the number and a template holding the numeric string do not read as a
    // change and re-issue the call on every deploy. Neither side refuses
    // here: the update path is state-replay-reachable, so an unusable value
    // simply reads as "no declared size" and leaves the live one alone.
    //
    // But it must SAY so. The metrics sibling below warns on its skip, and
    // without this the same junk value is a hard refusal on create and a
    // silent no-op on update — same template, opposite feedback, and no
    // signal at all on the update path (docs/provider-rules.md#pre-flight-refusal-when-a-provider-may-reject-what-cloudformation-forwards
    // requires the warn-and-skip arm to announce itself).
    const desiredSizeRead = readMaxRecordSize(properties['MaxRecordSizeInKiB'], mask);
    if (desiredSizeRead.kind === 'unusable') {
      warn(
        `${desiredSizeRead.reason}. Leaving the maximum record size on ${physicalId} ` +
          `unchanged; the same value is REFUSED on a template-path create`
      );
    }
    // A REMOVAL resets the size to AWS's default, as CloudFormation does
    // (go-to-k/cdkd#1160; CFn A/B, us-east-1: 2048 -> removed -> 1024, both
    // alone and beside a RetentionPeriodHours change). Only an ABSENT
    // desired side is a removal; an unusable one warned above and keeps the
    // live size. An unusable PREVIOUS side reads as the default, as the
    // retention sibling reads its own, so it triggers no reset call.
    const newMaxRecordSize =
      desiredSizeRead.kind === 'absent'
        ? DEFAULT_MAX_RECORD_SIZE_KIB
        : comparableRecordSize(properties['MaxRecordSizeInKiB'], mask);
    const recordedMaxRecordSize = comparableRecordSize(
      previousProperties['MaxRecordSizeInKiB'],
      mask
    );
    const oldMaxRecordSize = recordedMaxRecordSize ?? DEFAULT_MAX_RECORD_SIZE_KIB;
    if (newMaxRecordSize !== undefined && newMaxRecordSize !== oldMaxRecordSize) {
      this.logger.debug(
        `Updating max record size for ${physicalId}: from ${recordedMaxRecordSize ?? 'no value'} to ${newMaxRecordSize}`
      );
      markUnsettled('MaxRecordSizeInKiB');
      await this.getClient().send(
        new UpdateMaxRecordSizeCommand({
          StreamARN: await this.resolveStreamArn(physicalId),
          MaxRecordSizeInKiB: newMaxRecordSize,
        })
      );
      await this.waitForStreamActive(physicalId);
    }

    await this.reconcileDistributionStrategy(
      physicalId,
      streamMode,
      properties,
      previousProperties,
      mask,
      warn,
      markUnsettled
    );

    // Reconcile DesiredShardLevelMetrics. There is no "set" API — enhanced
    // monitoring is a set mutated by Enable / Disable — so the diff is
    // applied as a removal pass then an addition pass. Both sides are
    // expanded first so a template switching between `ALL` and the seven
    // explicit names is correctly a no-op rather than a full churn.
    //
    // ABSENT, UNUSABLE and a declared `[]` must not collapse to the same
    // empty list. Absent is a template REMOVAL, which sends nothing:
    // CloudFormation keeps the live metrics enabled (go-to-k/cdkd#7506,
    // measured: IncomingBytes and OutgoingBytes stayed enabled). A
    // `cdkd drift --revert` takes that arm too: its desired bag overlays the
    // baseline onto the live readback, which always emits the list, so an
    // absent key there only means no baseline ever held it. Only a rollback
    // revert (`replayingState`) converges an absent side, to the list AWS
    // reported after the restored record's deploy (`metrics-restore.ts`).
    // Unusable would disable metrics on the strength of a value cdkd could
    // not read, so it WARNS and skips the whole reconcile (the update path
    // cannot refuse — `rollback-executor` and `drift --revert` replay state
    // records through `update()`, where a throw has no template-side remedy).
    // A declared `[]` still disables every recorded metric; CloudFormation's
    // handling of it over a recorded list is unmeasured.
    //
    // go-to-k/cdkd#7563: two CloudFormation A/Bs (us-east-1) give its rule.
    // A previous template that OMITS the list: a declared non-empty list is
    // synced exactly to the live metrics ([IncomingBytes] -> removed, kept ->
    // [OutgoingBytes] left exactly [OutgoingBytes]), and a declared `[]` is a
    // no-op (IncomingBytes stayed). A previous template that DECLARES a list,
    // `[]` included, is diffed against that list only ([] at create ->
    // IncomingBytes enabled out of band -> [OutgoingBytes] left both, no
    // DisableEnhancedMonitoring). So only a record WITHOUT the list reads the
    // live metrics (one read, only for a non-empty declared list); an
    // UNUSABLE recorded list reads live too, since cdkd cannot diff against
    // it and the live metrics are the only truth. A rollback revert over a
    // record without the list sends nothing: the failed deploy REMOVED it,
    // which sent nothing, so AWS still holds what
    // it held before that deploy (an out-of-band metric included). An
    // UNSETTLED key keeps #5503's record-based previous side and its warning
    // naming the live metrics it leaves on.
    const desiredRead = readShardLevelMetrics(properties['DesiredShardLevelMetrics'], mask);
    if (desiredRead.kind === 'unusable') {
      warn(
        `${desiredRead.reason}. Leaving the shard-level metrics on ${physicalId} unchanged ` +
          `rather than disabling the live ones; the same value is REFUSED on a ` +
          `template-path create`
      );
    }
    const desiredMetrics = desiredRead.kind === 'usable' ? desiredRead.expanded : undefined;
    // A restored DECLARED list, `[]` included, is a plain diff against the
    // failed record, as CloudFormation rolls back to a template declaring it
    // (#7563's A/B rule); only a restored ABSENT list reads the snapshot.
    const desiredSet: MetricsName[] | undefined =
      desiredRead.kind === 'usable'
        ? desiredRead.metrics
        : desiredRead.kind === 'absent' &&
            context?.replayingState === true &&
            // A failed record holding no metrics enabled none to put back.
            previousMetricNames(previousProperties['DesiredShardLevelMetrics']).length > 0
          ? restoredShardLevelMetrics(context.restoredObservedProperties, warn, physicalId)
          : undefined;
    const unsettledMetrics = context?.unsettledProperties?.has('DesiredShardLevelMetrics') === true;
    const recordLacksMetrics =
      readShardLevelMetrics(previousProperties['DesiredShardLevelMetrics'], mask).kind !== 'usable';
    const metricsRevertOverRemoval =
      context?.replayingState === true &&
      desiredRead.kind === 'usable' &&
      recordLacksMetrics &&
      !unsettledMetrics;
    if (desiredSet !== undefined && !metricsRevertOverRemoval) {
      // The previous side comes from cdkd state, not the template, so it is
      // read leniently and never refused (the #1471 desired-side-only rule).
      const recordedNames = previousMetricNames(previousProperties['DesiredShardLevelMetrics']);
      const previousSet =
        desiredSet.length > 0 &&
        recordLacksMetrics &&
        context?.replayingState !== true &&
        !unsettledMetrics
          ? await this.readLiveShardLevelMetrics(physicalId)
          : recordedNames;
      const toDisable = previousSet.filter((m) => !desiredSet.includes(m));
      // go-to-k/cdkd#5503: converging an unsettled DesiredShardLevelMetrics
      // leaves every live metric that neither the record nor the template
      // names (`readUnsettled` keeps them off the previous side), as
      // CloudFormation does. Say so: one may be a metric the failed update
      // itself enabled.
      if (unsettledMetrics) {
        await this.warnUndeclaredLiveMetrics(
          physicalId,
          [...previousSet, ...desiredSet],
          warn,
          mask
        );
      }
      const toEnable = desiredSet.filter((m) => !previousSet.includes(m));
      if (toDisable.length > 0 || toEnable.length > 0) markUnsettled('DesiredShardLevelMetrics');
      if (toDisable.length > 0) {
        this.logger.debug(`Disabling ${toDisable.length} shard-level metric(s) on ${physicalId}`);
        await this.getClient().send(
          new DisableEnhancedMonitoringCommand({
            StreamName: physicalId,
            ShardLevelMetrics: toDisable,
          })
        );
        await this.waitForStreamActive(physicalId);
      }
      if (toEnable.length > 0) {
        this.logger.debug(`Enabling ${toEnable.length} shard-level metric(s) on ${physicalId}`);
        const enabled = await this.getClient().send(
          new EnableEnhancedMonitoringCommand({
            StreamName: physicalId,
            ShardLevelMetrics: toEnable,
          })
        );
        // go-to-k/cdkd#5498: AFTER the call resolved, the metrics it turned on
        // — the ones the response did not already report as current.
        // A live literal `ALL` names every metric, so it is expanded first.
        const current = expandShardLevelMetrics(enabled?.CurrentShardLevelMetrics ?? []);
        const before = new Set(Array.isArray(current) ? (current as unknown[]) : []);
        const added = toEnable.filter((metric) => !before.has(metric));
        if (added.length > 0) context?.markAttempted?.('DesiredShardLevelMetrics', added);
        await this.waitForStreamActive(physicalId);
      }
    }

    // The settled stream's attributes (go-to-k/cdkd#6242): only
    // DescribeStreamSummary reports WarmThroughput.
    const response = await this.getClient().send(
      new DescribeStreamSummaryCommand({ StreamName: physicalId })
    );

    return {
      physicalId,
      wasReplaced: false,
      attributes: streamAttributes(response.StreamDescriptionSummary),
      ...this.effectiveMetricsProperties(properties, desiredMetrics),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update Kinesis stream ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/**
 * Reconcile `RecordDistributionStrategy` on update (go-to-k/cdkd#2762) via
 * `UpdateStreamRecordDistributionStrategy`, which takes the stream ARN.
 *
 * - usable and different from the record: sent.
 * - ABSENT while the record held one: a template REMOVAL. CloudFormation
 *   resets it to `USER_PARTITION_KEY` (CFn A/B), so that is sent — unless the
 *   stream is now PROVISIONED, where the strategy does not apply and AWS
 *   accepts it only on ON_DEMAND.
 * - unusable: warned and left alone (the update path is state-replay
 *   reachable, so it cannot refuse; the same value is refused on create).
 *
 * The previous side is a state record, read leniently: an unusable one
 * counts as "not recorded".
 *
 * ON_DEMAND + `AUTO` -> PROVISIONED is refused by AWS whatever the template
 * says about the strategy: `UpdateStreamMode` refuses while `AUTO` is set,
 * and the strategy can only be set on ON_DEMAND. The mode switch runs before
 * this reconcile, so that update fails, as it does under CloudFormation,
 * which needs `USER_PARTITION_KEY` deployed first (CFn A/B on
 * go-to-k/cdkd#2762).
 */
export async function reconcileDistributionStrategy(
  this: KinesisStreamProvider,
  physicalId: string,
  streamMode: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  mask: MaskerFn,
  warn: (message: string) => void,
  markUnsettled: (key: string) => void
): Promise<void> {
  const desired = readDistributionStrategy(properties['RecordDistributionStrategy'], mask);
  if (desired.kind === 'unusable') {
    warn(
      `${desired.reason}. Leaving the record distribution strategy on ${physicalId} ` +
        `unchanged; the same value is REFUSED on a template-path create`
    );
    return;
  }
  const previous = readDistributionStrategy(previousProperties['RecordDistributionStrategy'], mask);
  const recorded = previous.kind === 'usable' ? previous.strategy : undefined;
  let target: RecordDistributionStrategy | undefined;
  if (desired.kind === 'usable') {
    if (desired.strategy === recorded) return;
    target = desired.strategy;
  } else {
    if (recorded === undefined || recorded === DEFAULT_RECORD_DISTRIBUTION_STRATEGY) return;
    // A PROVISIONED stream has no distribution strategy to reset: the
    // property applies to ON_DEMAND streams only (#2762), so nothing is sent.
    if (streamMode !== 'ON_DEMAND') return;
    target = DEFAULT_RECORD_DISTRIBUTION_STRATEGY;
  }
  this.logger.debug(
    mask(
      safeMsg`Updating record distribution strategy for ${physicalId}: from ${recorded ?? 'no value'} to ${target}`
    )
  );
  markUnsettled('RecordDistributionStrategy');
  await this.getClient().send(
    new UpdateStreamRecordDistributionStrategyCommand({
      StreamARN: await this.resolveStreamArn(physicalId),
      RecordDistributionStrategy: target,
    })
  );
  await this.waitForStreamActive(physicalId);
}

/**
 * The `effectiveProperties` half of the `ALL` expansion (issue #609).
 *
 * Returns a spreadable `{ effectiveProperties }` ONLY when the expansion
 * actually rewrote the declared value; otherwise `{}`, so the engine records
 * the desired bag verbatim (the `??` gate on the engine side treats an absent
 * field as "record the desired properties"). The returned bag is a COMPLETE
 * replacement, not a patch, per the `EffectivePropertiesResult` contract.
 */
export function effectiveMetricsProperties(
  this: KinesisStreamProvider,
  properties: Record<string, unknown>,
  expanded: unknown
): { effectiveProperties?: Record<string, unknown> } {
  // `undefined` means the caller sent NOTHING for this property — an absent
  // declaration, or a value it refused / skipped as unusable. There is no
  // "what we actually delivered" to record, and writing `undefined` into the
  // bag would erase the declared value from state rather than describe it.
  if (expanded === undefined) return {};
  if (expanded === properties['DesiredShardLevelMetrics']) return {};
  return { effectiveProperties: { ...properties, DesiredShardLevelMetrics: expanded } };
}

/**
 * Apply a diff between old and new CFn-shape Tags arrays via Kinesis's
 * `AddTagsToStream` (map shape) / `RemoveTagsFromStream` (TagKeys list)
 * APIs. Both sides are read through `planTagDiff` (go-to-k/cdkd#3994): an
 * unreadable record untags nothing.
 */
export async function applyTagDiff(
  this: KinesisStreamProvider,
  streamName: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  unsettled: {
    forceUpsert: boolean;
    beforeWrite: () => void;
    // go-to-k/cdkd#5498: the tag keys an accepted AddTagsToStream added that
    // the record lacked.
    afterAdded?: (keys: string[]) => void;
  } = {
    forceUpsert: false,
    beforeWrite: () => undefined,
  }
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  // go-to-k/cdkd#5487: unsettled Tags re-send every template tag (AWS may
  // lack the ones the failed update did not reach) and remove only the
  // recorded ones the template dropped.
  const tagsToAdd = Object.fromEntries(
    unsettled.forceUpsert ? planTagDiff(undefined, newTagsRaw).set : plan.set
  );
  const tagsToRemove = plan.remove;
  if (tagsToRemove.length > 0 || Object.keys(tagsToAdd).length > 0) unsettled.beforeWrite();

  if (tagsToRemove.length > 0) {
    await this.getClient().send(
      new RemoveTagsFromStreamCommand({ StreamName: streamName, TagKeys: tagsToRemove })
    );
    this.logger.debug(`Removed ${tagsToRemove.length} tag(s) from Kinesis stream ${streamName}`);
  }
  if (Object.keys(tagsToAdd).length > 0) {
    await this.getClient().send(
      new AddTagsToStreamCommand({ StreamName: streamName, Tags: tagsToAdd })
    );
    // A malformed recorded tag list cannot say which keys are new: record none
    // (a missing name only keeps a tag, never removes one).
    let recordedKeys: Set<string> | undefined;
    try {
      recordedKeys = new Set([...planTagDiff(undefined, oldTagsRaw).set.keys()]);
    } catch {
      recordedKeys = undefined;
    }
    unsettled.afterAdded?.(
      Object.keys(tagsToAdd).filter((key) => recordedKeys !== undefined && !recordedKeys.has(key))
    );
    this.logger.debug(
      `Added/updated ${Object.keys(tagsToAdd).length} tag(s) on Kinesis stream ${streamName}`
    );
  }
}

/**
 * go-to-k/cdkd#5503: warn about each live shard-level metric outside
 * `named`. It is left enabled, and the warning says how to disable it.
 * Best-effort: a failed read only loses the warning.
 */
export async function warnUndeclaredLiveMetrics(
  this: KinesisStreamProvider,
  physicalId: string,
  named: readonly string[],
  warn: (message: string) => void,
  mask: MaskerFn
): Promise<void> {
  let live: string[];
  try {
    const resp = await this.getClient().send(
      new DescribeStreamSummaryCommand({ StreamName: physicalId })
    );
    live = (resp.StreamDescriptionSummary?.EnhancedMonitoring ?? []).flatMap(
      (entry) => entry.ShardLevelMetrics ?? []
    );
  } catch {
    return;
  }
  const expandedLive = expandShardLevelMetrics(live);
  const undeclared = (Array.isArray(expandedLive) ? (expandedLive as string[]) : live).filter(
    (metric) => metric !== 'ALL' && !named.includes(metric)
  );
  if (undeclared.length === 0) return;
  // A secret-derived stream name is masked in the message, so a command
  // carrying it would not run: it is withheld, as the DynamoDB warning does.
  const secretDerived = mask(physicalId) !== physicalId;
  warn(
    `Kinesis stream ${physicalId} has shard-level metrics enabled that neither cdkd's record ` +
      `nor the template declares (${undeclared.join(', ')}), so cdkd left them enabled while ` +
      `converging the unsettled DesiredShardLevelMetrics (CloudFormation never disables a ` +
      `metric it did not record). Another tool may have enabled them, or an earlier failed ` +
      `cdkd update may have; cdkd cannot tell which. If they should be off, disable them ` +
      (secretDerived
        ? `with DisableEnhancedMonitoring for those metrics.`
        : `with: aws kinesis disable-enhanced-monitoring --stream-name ${physicalId} ` +
          `--shard-level-metrics ${undeclared.join(' ')} (in the stream's region)`)
  );
}
