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

export async function update(
  this: KinesisStreamProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const mask = maskerOrIdentity(context?.maskSecrets);
  const warn = (message: string): void => this.logger.warn(mask(message));

  this.logger.debug(`Updating Kinesis stream ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  // A state replay must not refuse an unusable retention; it keeps the stream's value.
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
  // Call before each mutating call, so a failure leaves the key unsettled for the next deploy to
  // converge.
  const markUnsettled = (key: string): void => context?.markUnsettled?.(key);
  const previousRetention = readRetentionHours(previousProperties['RetentionPeriodHours'], mask);

  // CloudFormation refuses dropping ShardCount while PROVISIONED or switching from ON_DEMAND
  // without it; `?? 1` would reshard to one. State replays are exempt.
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
    // Don't use readConfigString on the previous side: a malformed state value would make the
    // stack permanently undeployable.
    const oldStreamMode =
      ((previousProperties['StreamModeDetails'] as Record<string, unknown> | undefined)?.[
        'StreamMode'
      ] as string) || 'PROVISIONED';

    // Switch StreamMode before any ShardCount work: UpdateShardCount is invalid on ON_DEMAND.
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

    if (streamMode === 'PROVISIONED') {
      const newShardCount = Number(properties['ShardCount'] ?? 1);
      // After a mode switch, or an unsettled one, the record can't be trusted for the shard count:
      // read the live one.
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

        await this.waitForStreamActive(physicalId);
      }
    }

    // A removed retention sends nothing (CloudFormation keeps it); only rollback reverts and
    // unsettled keys converge it.
    const effectiveNewRetention: number | undefined =
      desiredRetention.kind === 'usable'
        ? (desiredRetention.hours ?? 24)
        : desiredRetention.kind === 'absent'
          ? absentRetentionTarget(context, previousRetention.kind === 'usable', warn, physicalId)
          : undefined;
    // With no recorded retention, compare to the live value, never a guessed 24. A rollback over a
    // removal sends nothing: lowering it could delete records.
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
      const stop = (): Promise<unknown> =>
        this.getClient().send(
          new StopStreamEncryptionCommand({
            StreamName: physicalId,
            EncryptionType: 'KMS' as EncryptionType,
            KeyId: oldKeyId,
          })
        );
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

    const desiredSizeRead = readMaxRecordSize(properties['MaxRecordSizeInKiB'], mask);
    if (desiredSizeRead.kind === 'unusable') {
      warn(
        `${desiredSizeRead.reason}. Leaving the maximum record size on ${physicalId} ` +
          `unchanged; the same value is REFUSED on a template-path create`
      );
    }
    // CloudFormation resets a removed size to the default; an unusable desired value keeps the
    // live size.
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

    // A removed list sends nothing (CFn keeps metrics). Diff a declared list against the recorded
    // one; read live metrics only if the record has none or unusable.
    const desiredRead = readShardLevelMetrics(properties['DesiredShardLevelMetrics'], mask);
    if (desiredRead.kind === 'unusable') {
      warn(
        `${desiredRead.reason}. Leaving the shard-level metrics on ${physicalId} unchanged ` +
          `rather than disabling the live ones; the same value is REFUSED on a ` +
          `template-path create`
      );
    }
    const desiredMetrics = desiredRead.kind === 'usable' ? desiredRead.expanded : undefined;
    // A restored declared list, [] included, is a plain diff; only a restored absent list reads
    // the snapshot.
    const desiredSet: MetricsName[] | undefined =
      desiredRead.kind === 'usable'
        ? desiredRead.metrics
        : desiredRead.kind === 'absent' &&
            context?.replayingState === true &&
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
      const recordedNames = previousMetricNames(previousProperties['DesiredShardLevelMetrics']);
      const previousSet =
        desiredSet.length > 0 &&
        recordLacksMetrics &&
        context?.replayingState !== true &&
        !unsettledMetrics
          ? await this.readLiveShardLevelMetrics(physicalId)
          : recordedNames;
      const toDisable = previousSet.filter((m) => !desiredSet.includes(m));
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
        const current = expandShardLevelMetrics(enabled?.CurrentShardLevelMetrics ?? []);
        const before = new Set(Array.isArray(current) ? (current as unknown[]) : []);
        const added = toEnable.filter((metric) => !before.has(metric));
        if (added.length > 0) context?.markAttempted?.('DesiredShardLevelMetrics', added);
        await this.waitForStreamActive(physicalId);
      }
    }

    // Only DescribeStreamSummary reports WarmThroughput.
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
    // RecordDistributionStrategy applies to ON_DEMAND streams only.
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

export function effectiveMetricsProperties(
  this: KinesisStreamProvider,
  properties: Record<string, unknown>,
  expanded: unknown
): { effectiveProperties?: Record<string, unknown> } {
  if (expanded === undefined) return {};
  if (expanded === properties['DesiredShardLevelMetrics']) return {};
  return { effectiveProperties: { ...properties, DesiredShardLevelMetrics: expanded } };
}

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
  // Unsettled Tags re-send every template tag, and remove only recorded ones the template dropped.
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
    // A malformed recorded list records no added keys: a missing name only keeps a tag, never
    // removes one.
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
  // A secret-derived stream name is masked, so withhold the command: it would not run.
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
