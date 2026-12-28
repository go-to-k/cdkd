import type { EFSProvider } from '../efs-provider.js';
import { cdkdRemedy, deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  UpdateFileSystemCommand,
  DeleteFileSystemCommand,
  PutLifecycleConfigurationCommand,
  PutBackupPolicyCommand,
  PutFileSystemPolicyCommand,
  DeleteFileSystemPolicyCommand,
  UpdateFileSystemProtectionCommand,
  DescribeReplicationConfigurationsCommand,
  DeleteReplicationConfigurationCommand,
  type DescribeReplicationConfigurationsCommandOutput,
  FileSystemNotFound,
  type ThroughputMode,
  type LifecyclePolicy,
  type Status,
  type ReplicationOverwriteProtection,
} from '@aws-sdk/client-efs';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { markDeleteStarted } from '../../delete-started.js';
import {
  isInterruptedWaitError,
  startInterruptWatch,
  type InterruptWatch,
} from '../../interrupt-watch.js';
import {
  deadlineSleep,
  enclosingDeadlineExpired,
  enclosingDeadlineRemainingMs,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  efsReplicaOrder,
  efsReplicaSurvivors,
} from '../../cloud-control/efs-replica-companions.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceUpdateResult } from '../../../types/resource.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import { waitForBackupPolicySettled } from './settle-waits.js';
import { immutablePropertyChange, type ImmutableProperty } from '../../immutable-property-guard.js';

export const EFS_FILE_SYSTEM_IMMUTABLE_PROPERTIES: readonly ImmutableProperty[] = [
  { key: 'Encrypted', awsDefault: false, same: (a, b) => String(a) === String(b) },
  { key: 'KmsKeyId' },
  { key: 'PerformanceMode', awsDefault: 'generalPurpose' },
  { key: 'AvailabilityZoneName' },
];

export async function updateFileSystem(
  this: EFSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  stateBorneDesired: boolean
): Promise<ResourceUpdateResult> {
  for (const spec of EFS_FILE_SYSTEM_IMMUTABLE_PROPERTIES) {
    const { key } = spec;
    const moved = immutablePropertyChange(
      spec,
      properties,
      previousProperties,
      stateBorneDesired ? { replayingState: true } : undefined
    );
    if (moved !== undefined) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `AWS EFS FileSystem ${key} is immutable on AWS — UpdateFileSystem does not accept ${key}; the property is fixed at creation. Re-deploy with ${deployReplaceCommand(true)} (the type is in cdkd's stateful-recreate guard set, so a bare --replace is refused a second time with STATEFUL_REPLACE_BLOCKED), or destroy + redeploy the stack.`
      );
    }
  }

  const newThroughputMode = properties['ThroughputMode'] as ThroughputMode | undefined;
  const newProvisioned = properties['ProvisionedThroughputInMibps'] as number | undefined;
  const oldThroughputMode = previousProperties['ThroughputMode'] as ThroughputMode | undefined;
  const oldProvisioned = previousProperties['ProvisionedThroughputInMibps'] as number | undefined;

  // CloudFormation rejects 'provisioned' without a throughput value: refuse only if throughput
  // would change; a state replay only warns.
  const throughputValueMissing =
    newThroughputMode === 'provisioned' &&
    newProvisioned === undefined &&
    (oldProvisioned !== undefined || oldThroughputMode !== 'provisioned');
  // cfn-verdict: efs-provisioned-throughput-missing (dated in scripts/cfn-verdicts.ts, #8006)
  if (throughputValueMissing) {
    if (!stateBorneDesired) {
      throw new ProvisioningError(
        `Failed to update EFS FileSystem ${logicalId}: Throughput value must be specified for provisioned throughput mode. ` +
          `The template sets ThroughputMode: provisioned without ProvisionedThroughputInMibps, which CloudFormation rejects too. ` +
          `Set ProvisionedThroughputInMibps, or change ThroughputMode (e.g. to bursting or elastic).`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    log.warn(
      `EFS FileSystem ${logicalId}: the desired properties (from cdkd state or an AWS readback, not the template) set ThroughputMode: provisioned without ProvisionedThroughputInMibps, ` +
        `which AWS rejects; leaving the file system's throughput as it is on AWS and applying the rest of the update. ` +
        `Its throughput may now differ from the record: run ${cdkdRemedy('cdkd drift')} to see it.`
    );
  }
  const effectiveThroughputMode =
    newThroughputMode === undefined &&
    newProvisioned === undefined &&
    oldThroughputMode === 'provisioned'
      ? ('bursting' as ThroughputMode)
      : newThroughputMode;

  const throughputModeChanged =
    !throughputValueMissing &&
    effectiveThroughputMode !== undefined &&
    effectiveThroughputMode !== oldThroughputMode;
  const provisionedChanged = newProvisioned !== undefined && newProvisioned !== oldProvisioned;

  const changed = (key: string): boolean =>
    JSON.stringify(properties[key]) !== JSON.stringify(previousProperties[key]);
  const lifecycleChanged = changed('LifecyclePolicies');
  const backupChanged = changed('BackupPolicy');
  const policyChanged = changed('FileSystemPolicy') || changed('BypassPolicyLockoutSafetyCheck');
  const protectionChanged = changed('FileSystemProtection');
  const tagsChanged = changed('FileSystemTags');
  if (tagsChanged) {
    refuseMalformedDesiredTags(
      properties['FileSystemTags'],
      resourceType,
      logicalId,
      physicalId,
      'FileSystemTags'
    );
  }

  if (
    !throughputModeChanged &&
    !provisionedChanged &&
    !lifecycleChanged &&
    !backupChanged &&
    !policyChanged &&
    !protectionChanged &&
    !tagsChanged
  ) {
    log.debug(`No mutable diff for EFS FileSystem ${logicalId}, skipping update`);
    return { physicalId, wasReplaced: false };
  }

  log.debug(`Updating EFS FileSystem ${logicalId}: ${physicalId}`);

  try {
    const applyLifecycle = (): Promise<void> =>
      this.applyLifecyclePolicies(
        physicalId,
        properties['LifecyclePolicies'],
        log,
        previousProperties['LifecyclePolicies']
      );
    // Only an elastic file system can hold a TransitionToArchive policy: one leaving goes before the
    // mode changes, one arriving after.
    const archiveLeaves =
      lifecycleChanged &&
      holdsArchiveTransition(previousProperties['LifecyclePolicies']) &&
      !holdsArchiveTransition(properties['LifecyclePolicies']);
    if (archiveLeaves) await applyLifecycle();
    if (throughputModeChanged || provisionedChanged) {
      try {
        await this.getClient().send(
          new UpdateFileSystemCommand({
            FileSystemId: physicalId,
            ...(throughputModeChanged && { ThroughputMode: effectiveThroughputMode }),
            ...(provisionedChanged && { ProvisionedThroughputInMibps: newProvisioned }),
          })
        );
      } catch (error) {
        if (!isThroughputAlreadyHeld(error)) throw error;
        log.debug(`EFS FileSystem ${physicalId} already has the requested throughput`);
      }

      await this.waitForFileSystemAvailable(physicalId, logicalId, resourceType, log);
    }

    if (lifecycleChanged && !archiveLeaves) await applyLifecycle();
    if (backupChanged) {
      await this.applyBackupPolicy(physicalId, properties['BackupPolicy'], log);
    }
    if (policyChanged) {
      if (
        properties['FileSystemPolicy'] === undefined &&
        previousProperties['FileSystemPolicy'] !== undefined
      ) {
        await this.deleteFileSystemPolicy(physicalId, log);
      } else {
        await this.applyFileSystemPolicy(
          physicalId,
          properties['FileSystemPolicy'],
          properties['BypassPolicyLockoutSafetyCheck'],
          log
        );
      }
    }
    if (protectionChanged) {
      await this.applyFileSystemProtection(physicalId, properties['FileSystemProtection'], log);
    }
    if (tagsChanged) {
      await this.applyTagDiff(
        physicalId,
        resourceType,
        logicalId,
        previousProperties['FileSystemTags'],
        properties['FileSystemTags'],
        log
      );
    }

    log.debug(`Successfully updated EFS FileSystem ${logicalId}`);

    return { physicalId, wasReplaced: false };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update EFS FileSystem ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/** EFS refuses the mode it already has, which a rollback of a refused mode change asks for. */
function isThroughputAlreadyHeld(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'BadRequest' &&
    /same as the current mode and value/i.test(error.message)
  );
}

function holdsArchiveTransition(policies: unknown): boolean {
  return (
    Array.isArray(policies) &&
    policies.some((policy: LifecyclePolicy | null) => policy?.TransitionToArchive != null)
  );
}

export async function applyLifecyclePolicies(
  this: EFSProvider,
  fileSystemId: string,
  spec: unknown,
  log: MaskedLogSinks,
  previousSpec?: unknown
): Promise<void> {
  if (spec === undefined) {
    if (previousSpec === undefined) return;
  }
  const policies = (spec as LifecyclePolicy[] | undefined) ?? [];
  await this.retryOnTransientControlPlane(
    () =>
      this.getClient().send(
        new PutLifecycleConfigurationCommand({
          FileSystemId: fileSystemId,
          LifecyclePolicies: policies,
        })
      ),
    `set LifecyclePolicies on ${fileSystemId}`,
    log
  );
  log.debug(`Set ${policies.length} LifecyclePolicy entry(ies) on EFS FileSystem ${fileSystemId}`);
}

export async function applyBackupPolicy(
  this: EFSProvider,
  fileSystemId: string,
  spec: unknown,
  log: MaskedLogSinks
): Promise<void> {
  if (spec === undefined || spec === null) return;
  const status = (spec as { Status?: string }).Status;
  if (status === undefined) return;
  const answered = await this.retryOnTransientControlPlane(
    () =>
      this.getClient().send(
        new PutBackupPolicyCommand({
          FileSystemId: fileSystemId,
          BackupPolicy: { Status: status as Status },
        })
      ),
    `set BackupPolicy on ${fileSystemId}`,
    log
  );
  await waitForBackupPolicySettled(
    this.getClient(),
    fileSystemId,
    status,
    answered?.BackupPolicy?.Status,
    log
  );
  log.debug(`Set BackupPolicy Status=${log.value(status)} on EFS FileSystem ${fileSystemId}`);
}

export async function applyFileSystemPolicy(
  this: EFSProvider,
  fileSystemId: string,
  policy: unknown,
  bypass: unknown,
  log: MaskedLogSinks
): Promise<void> {
  if (policy === undefined || policy === null) return;
  const policyString = typeof policy === 'string' ? policy : JSON.stringify(policy);
  await this.retryOnTransientControlPlane(
    () =>
      this.getClient().send(
        new PutFileSystemPolicyCommand({
          FileSystemId: fileSystemId,
          Policy: policyString,
          BypassPolicyLockoutSafetyCheck: bypass === undefined ? undefined : Boolean(bypass),
        })
      ),
    `set FileSystemPolicy on ${fileSystemId}`,
    log
  );
  log.debug(`Set FileSystemPolicy on EFS FileSystem ${fileSystemId}`);
}

export async function deleteFileSystemPolicy(
  this: EFSProvider,
  fileSystemId: string,
  log: MaskedLogSinks
): Promise<void> {
  await this.retryOnTransientControlPlane(
    () => this.getClient().send(new DeleteFileSystemPolicyCommand({ FileSystemId: fileSystemId })),
    `delete FileSystemPolicy on ${fileSystemId}`,
    log
  );
  log.debug(`Deleted FileSystemPolicy on EFS FileSystem ${fileSystemId}`);
}

export async function applyFileSystemProtection(
  this: EFSProvider,
  fileSystemId: string,
  spec: unknown,
  log: MaskedLogSinks
): Promise<void> {
  if (spec === undefined || spec === null) return;
  const protection = (spec as { ReplicationOverwriteProtection?: string })
    .ReplicationOverwriteProtection;
  if (protection === undefined) return;
  await this.retryOnTransientControlPlane(
    () =>
      this.getClient().send(
        new UpdateFileSystemProtectionCommand({
          FileSystemId: fileSystemId,
          ReplicationOverwriteProtection: protection as ReplicationOverwriteProtection,
        })
      ),
    `set FileSystemProtection on ${fileSystemId}`,
    log
  );
  log.debug(
    `Set ReplicationOverwriteProtection=${log.value(protection)} on EFS FileSystem ${fileSystemId}`
  );
}

export const REPLICATION_TEARDOWN_WAIT = { intervalMs: 15_000, attempts: 60 };

async function sleepUnlessInterrupted(ms: number, watch: InterruptWatch): Promise<void> {
  for (let left = ms; ; left -= 1_000) {
    if (watch.isInterrupted()) throw watch.onInterrupted();
    if (left <= 0) return;
    await deadlineSleep(Math.min(1_000, left));
  }
}

function isReplicationRefusal(error: unknown): boolean {
  const e = error as { name?: unknown; message?: unknown } | null;
  return (
    e?.name === 'FileSystemInUse' && typeof e.message === 'string' && /replication/i.test(e.message)
  );
}

/**
 * Never delete the replication of a file system that is only a DESTINATION: it belongs to the
 * source's configuration.
 */
async function deleteOwnReplication(
  this: EFSProvider,
  fileSystemId: string,
  onRead: (read: DescribeReplicationConfigurationsCommandOutput) => void
): Promise<boolean> {
  const resp = await this.getClient()
    .send(new DescribeReplicationConfigurationsCommand({ FileSystemId: fileSystemId }))
    .catch(() => undefined);
  const own = (resp?.Replications ?? []).find((r) => r.SourceFileSystemId === fileSystemId);
  if (!own) return false;
  onRead(resp!);
  const destinations = own.Destinations ?? [];
  if (destinations.length > 0 && destinations.every((d) => d.Status === 'DELETING')) return true;
  try {
    await this.getClient().send(
      new DeleteReplicationConfigurationCommand({ SourceFileSystemId: fileSystemId })
    );
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name !== 'ReplicationNotFound') throw error;
  }
  this.logger.debug(
    safeMsg`Deleted the replication configuration of EFS FileSystem ${fileSystemId} before deleting it`
  );
  return true;
}

export async function deleteFileSystem(
  this: EFSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting EFS FileSystem ${logicalId}: ${physicalId}`);

  const send = (): Promise<unknown> =>
    this.getClient().send(new DeleteFileSystemCommand({ FileSystemId: physicalId }));
  let replicationDeleted = false;
  let replication: DescribeReplicationConfigurationsCommandOutput | undefined;
  try {
    try {
      await send();
    } catch (error) {
      if (!isReplicationRefusal(error)) throw error;
      replicationDeleted = await deleteOwnReplication.call(this, physicalId, (read) => {
        replication = read;
      });
      if (!replicationDeleted) throw error;
      const watch = startInterruptWatch(`EFS FileSystem ${logicalId} (replication teardown)`);
      // The resource deadline does not cancel this call: the wait must not outlive it, nor send
      // DeleteFileSystem after it expires.
      const deadline = Date.now() + enclosingDeadlineRemainingMs();
      let lastRefusal: unknown = error;
      try {
        for (let attempt = 1; attempt <= REPLICATION_TEARDOWN_WAIT.attempts; attempt++) {
          const left = deadline - Date.now();
          if (left <= 0 || enclosingDeadlineExpired()) break;
          await sleepUnlessInterrupted(Math.min(REPLICATION_TEARDOWN_WAIT.intervalMs, left), watch);
          if (enclosingDeadlineExpired()) break;
          try {
            throwIfDeadlineExpired();
            await send();
            lastRefusal = undefined;
            break;
          } catch (retryError) {
            if (!isReplicationRefusal(retryError)) throw retryError;
            lastRefusal = retryError;
          }
        }
        if (lastRefusal !== undefined) throw lastRefusal;
      } finally {
        watch.dispose();
      }
    }
    this.logger.debug(`Successfully deleted EFS FileSystem ${logicalId}`);
    if (replicationDeleted)
      await warnReplicaLeft.call(this, logicalId, physicalId, replication, context);
  } catch (error) {
    if (isInterruptedWaitError(error)) {
      if (replicationDeleted) {
        await warnReplicaLeft.call(this, logicalId, physicalId, replication, context, true);
        throw markDeleteStarted(error);
      }
      throw error;
    }
    if (error instanceof FileSystemNotFound) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`EFS FileSystem ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
    const step =
      replicationDeleted && isReplicationRefusal(error)
        ? ' (its replication configuration was deleted, and the teardown had not finished;' +
          ' re-run destroy once it has)'
        : '';
    const thrown = this.wrapDeleteError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete EFS FileSystem ${logicalId}: ${text}${step}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    if (replicationDeleted) {
      await warnReplicaLeft.call(this, logicalId, physicalId, replication, context, true);
    }
    throw replicationDeleted ? markDeleteStarted(thrown) : thrown;
  }
}

async function warnReplicaLeft(
  this: EFSProvider,
  logicalId: string,
  physicalId: string,
  read: DescribeReplicationConfigurationsCommandOutput | undefined,
  context: DeleteContext | undefined,
  failed = false
): Promise<void> {
  // Never throws: a warning must not fail a finished delete or replace a failed delete's error.
  try {
    let region = '<region>';
    try {
      region = (await this.getClient().config.region()) ?? region;
    } catch {
      // `<region>` withholds the commands rather than print a wrong one.
    }
    const found = efsReplicaSurvivors(read, physicalId, undefined, region, context?.maskSecrets);
    if (found.survivors.length === 0 && found.unidentified.length === 0) return;
    const lines = [
      ...found.survivors.map(
        (s) =>
          safeMsg`  - ${s.what}:` + s.commands.map((c) => safeMsg`\n      ${c.render()}`).join('')
      ),
      ...found.unidentified.map((u) => safeMsg`  - not identified: ${u}`),
    ];
    // The destination may be a file system the user made: never call it EFS's.
    this.logger.warn(
      (failed
        ? safeMsg`The delete of ${logicalId} (AWS::EFS::FileSystem) did not finish, after cdkd deleted its replication configuration`
        : safeMsg`Deleted ${logicalId} (AWS::EFS::FileSystem) after deleting its replication configuration`) +
        safeMsg` (set up outside the template), as CloudFormation's delete does, which leaves the ` +
        safeMsg`destination file system in AWS; cdkd does not delete it, and it keeps billing for ` +
        safeMsg`the data it stores. If EFS created it for this replication and nothing else uses it, ` +
        safeMsg`delete it yourself:\n${asIsMessage(lines.join('\n'))}` +
        (found.survivors.length > 0 ? safeMsg`\n  ${efsReplicaOrder(found.survivors)}` : '')
    );
  } catch (error) {
    this.logger.debug(
      safeMsg`Could not name the replication destination of ${logicalId}: ${describeAwsFailure(error).summary}`
    );
  }
}
