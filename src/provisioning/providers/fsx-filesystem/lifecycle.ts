import { endWaitIfInterrupted } from '../../interrupt-watch.js';
import type { FSxFileSystemProvider } from '../fsx-filesystem-provider.js';
import {
  DescribeFileSystemsCommand,
  FileSystemNotFound,
  FileSystemLifecycle,
  type FileSystem,
} from '@aws-sdk/client-fsx';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { ResourceIdentityVerdict } from '../../../types/resource.js';
import {
  FILE_SYSTEM_ID_PATTERN,
  FILE_SYSTEM_NOT_LIVE_LIFECYCLES,
  isTransientFsxError,
} from './shared.js';
import { sdkWaitCapMs, type SdkWaitDeadline } from '../../resource-timeout-registry.js';
import {
  EARLIER_RUN_CLOCK_MARGIN_MS,
  earliestOwnCreationTime,
  serverClockReading,
  withServerClock,
} from '../server-clock.js';
import { deadlineRetrySleep, deadlineSleep } from '../../../deployment/resource-deadline.js';
import { failedReadNote, type FailedReads, type OnInterrupt } from '../../status-read-again.js';

export async function isSameResource(
  this: FSxFileSystemProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (resourceType !== 'AWS::FSx::FileSystem') return 'unknown';
  if (
    !FILE_SYSTEM_ID_PATTERN.test(journaledPhysicalId) ||
    !FILE_SYSTEM_ID_PATTERN.test(record.physicalId)
  ) {
    return 'unknown';
  }
  if (journaledPhysicalId === record.physicalId) return 'same';
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordRead = await this.readFileSystemForIdentity(record.physicalId);
  if (
    recordRead === undefined ||
    recordRead.id !== record.physicalId ||
    FILE_SYSTEM_NOT_LIVE_LIFECYCLES.has(recordRead.lifecycle ?? '')
  ) {
    return 'unknown';
  }
  const journaledRead = await this.readFileSystemForIdentity(journaledPhysicalId);
  return journaledRead?.id === record.physicalId ? 'same' : 'different';
}

export async function readFileSystemForIdentity(
  this: FSxFileSystemProvider,
  fileSystemId: string
): Promise<{ id: string; lifecycle: string | undefined } | undefined> {
  let response;
  try {
    response = await this.getClient().send(
      new DescribeFileSystemsCommand({ FileSystemIds: [fileSystemId] })
    );
  } catch (error) {
    if (error instanceof FileSystemNotFound) return undefined;
    throw error;
  }
  const fileSystems = response.FileSystems ?? [];
  if (fileSystems.length !== 1 || typeof fileSystems[0]?.FileSystemId !== 'string') {
    throw new Error('DescribeFileSystems did not return exactly the file system asked for');
  }
  return { id: fileSystems[0].FileSystemId, lifecycle: fileSystems[0].Lifecycle };
}

/**
 * FSx reports no client request token. Every live file system created since `sentAt` can be the one
 * that create made, so only an empty answer proves something. `afterSend` is the stricter reading
 * that a create itself is judged by.
 */
export async function fileSystemsCreatedSince(
  this: FSxFileSystemProvider,
  resourceType: string,
  sentAt: number
): Promise<Array<{ id: string; afterSend: boolean }>> {
  assertFileSystemType(resourceType);
  const found: Array<{ id: string; afterSend: boolean }> = [];
  let nextToken: string | undefined;
  do {
    const command = withServerClock(
      new DescribeFileSystemsCommand({ ...(nextToken !== undefined && { NextToken: nextToken }) })
    );
    const page = await this.getClient().send(command);
    const ownSince = earliestOwnCreationTime(sentAt, serverClockReading(command));
    const possibleSince = Math.min(ownSince, sentAt) - EARLIER_RUN_CLOCK_MARGIN_MS;
    for (const fs of page.FileSystems ?? []) {
      if (fs.Lifecycle === 'DELETING') continue;
      const createdAt = fs.CreationTime?.getTime();
      if (createdAt !== undefined && createdAt < possibleSince) continue;
      if (fs.FileSystemId === undefined) {
        throw new Error('DescribeFileSystems answered a file system with no FileSystemId');
      }
      found.push({
        id: fs.FileSystemId,
        afterSend: createdAt !== undefined && createdAt >= ownSince,
      });
    }
    nextToken = page.NextToken;
  } while (nextToken !== undefined && nextToken !== '');
  return found;
}

/** Whether a file system this stack made is still there; one on its way out is not. */
export async function fileSystemExists(
  this: FSxFileSystemProvider,
  resourceType: string,
  fileSystemId: string
): Promise<boolean> {
  assertFileSystemType(resourceType);
  const read = await this.readFileSystemForIdentity(fileSystemId);
  return read !== undefined && read.lifecycle !== 'DELETING';
}

function assertFileSystemType(resourceType: string): void {
  if (resourceType !== 'AWS::FSx::FileSystem') {
    throw new Error(`${resourceType} takes no create token`);
  }
}

export async function describeForPoll(
  this: FSxFileSystemProvider,
  fileSystemId: string,
  transientState: FailedReads,
  onInterrupt: OnInterrupt
): Promise<FileSystem | undefined> {
  try {
    const response = await this.getClient().send(
      new DescribeFileSystemsCommand({ FileSystemIds: [fileSystemId] })
    );
    transientState.count = 0;
    transientState.error = undefined;
    if ((response.FileSystems?.length ?? 0) > 1)
      throw new Error('DescribeFileSystems returned multiple results for a single file system');
    return response.FileSystems?.[0];
  } catch (error) {
    const msg = describeAwsFailure(error).detail;
    if (isTransientFsxError(error)) {
      if (onInterrupt === 'ends-on-interrupt')
        endWaitIfInterrupted(`FSx file system ${fileSystemId}`);
      transientState.count += 1;
      transientState.error = error;
      this.logger.debug(
        `Transient DescribeFileSystems error while polling ${fileSystemId} (${transientState.count} in a row): ${msg} — retrying`
      );
      return undefined;
    }
    throw error;
  }
}

export async function waitForFileSystemAvailable(
  this: FSxFileSystemProvider,
  fileSystemId: string,
  logicalId: string,
  resourceType: string,
  mask?: MaskerFn
): Promise<FileSystem> {
  const startTime = Date.now();
  const capMs = sdkWaitCapMs('AWS::FSx::FileSystem', this.maxWaitMs);
  const transientState: FailedReads = { count: 0 };

  while (Date.now() - startTime < capMs) {
    const fs = await this.describeForPoll(fileSystemId, transientState, 'ends-on-interrupt');
    const lifecycle = fs?.Lifecycle;

    if (fs && lifecycle === 'AVAILABLE') return fs;

    if (lifecycle === 'FAILED' || lifecycle === 'MISCONFIGURED') {
      throw this.wrapStatusReasonError(
        mask,
        fs?.FailureDetails?.Message,
        (text, cause) =>
          new ProvisioningError(
            `FSx FileSystem ${fileSystemId} entered lifecycle state ${lifecycle}: ${text}`,
            resourceType,
            logicalId,
            fileSystemId,
            cause
          )
      );
    }

    this.logger.debug(
      `FSx FileSystem ${fileSystemId} state: ${lifecycle ?? 'unknown'}, waiting...`
    );
    await deadlineSleep(this.pollIntervalMs);
  }

  throw new ProvisioningError(
    `Timed out waiting for FSx FileSystem ${fileSystemId} to become AVAILABLE (${Math.round(capMs / 60000)} min)${failedReadNote(transientState.error)}`,
    resourceType,
    logicalId,
    fileSystemId
  );
}

/**
 * Describe may lag. A new write may need proof its action started, while a prior
 * write only needs to settle, even if it failed.
 */
export async function waitForUpdateActionComplete(
  this: FSxFileSystemProvider,
  fileSystemId: string,
  logicalId: string,
  resourceType: string,
  actionThresholdMs: number | 'prior',
  requireActionObservation: boolean,
  deadline: SdkWaitDeadline,
  mask?: MaskerFn
): Promise<FileSystem> {
  const transientState: FailedReads = { count: 0 };
  let seenTrackedAction = false;
  let priorAvailable = false;

  while (Date.now() < deadline.expiresAt) {
    const fs = await this.describeForPoll(fileSystemId, transientState, 'ends-on-interrupt');

    if (fs) {
      const updateActions = (fs.AdministrativeActions ?? []).filter(
        (a) =>
          a.AdministrativeActionType === 'FILE_SYSTEM_UPDATE' &&
          (actionThresholdMs === 'prior' ||
            a.RequestTime === undefined ||
            a.RequestTime.getTime() >= actionThresholdMs)
      );
      if (updateActions.length > 0) seenTrackedAction = true;
      const failed = updateActions.find((a) => a.Status === 'FAILED');
      if (failed && actionThresholdMs !== 'prior') {
        throw this.wrapStatusReasonError(
          mask,
          failed.FailureDetails?.Message,
          (text, cause) =>
            new ProvisioningError(
              `FSx FileSystem ${fileSystemId} update failed (FILE_SYSTEM_UPDATE administrative action): ${text}`,
              resourceType,
              logicalId,
              fileSystemId,
              cause
            )
        );
      }
      const inProgress = updateActions.some(
        (a) => a.Status === 'PENDING' || a.Status === 'IN_PROGRESS'
      );
      const available = !inProgress && fs.Lifecycle === 'AVAILABLE';
      // An earlier write has no timestamp to match. A lagging first read can still show AVAILABLE.
      const observationSatisfied =
        !requireActionObservation ||
        (actionThresholdMs === 'prior' ? priorAvailable : seenTrackedAction);
      if (available && observationSatisfied) return fs;
      priorAvailable = available;

      this.logger.debug(
        `FSx FileSystem ${fileSystemId} update in progress (lifecycle: ${fs.Lifecycle ?? 'unknown'}), waiting...`
      );
    }

    await deadlineSleep(this.pollIntervalMs);
  }

  throw new ProvisioningError(
    `Timed out waiting for FSx FileSystem ${fileSystemId} update to complete (${Math.round(deadline.capMs / 60000)} min)${failedReadNote(transientState.error)}`,
    resourceType,
    logicalId,
    fileSystemId
  );
}

export async function describeDeleteTarget(provider: FSxFileSystemProvider, fileSystemId: string) {
  const response = await provider
    .getClient()
    .send(new DescribeFileSystemsCommand({ FileSystemIds: [fileSystemId] }));
  const systems = response.FileSystems;
  const fs = systems?.[0];
  if (
    !Array.isArray(systems) ||
    systems.length !== 1 ||
    response.NextToken !== undefined ||
    fs?.FileSystemId !== fileSystemId ||
    fs.Lifecycle === undefined ||
    !Object.values(FileSystemLifecycle).includes(fs.Lifecycle)
  ) {
    throw new Error(
      'DescribeFileSystems did not return exactly the requested file system and its lifecycle. Check its status in FSx and retry deletion.'
    );
  }
  return { lifecycle: fs.Lifecycle, failure: fs.FailureDetails };
}

export async function waitForFileSystemDeleted(
  this: FSxFileSystemProvider,
  fileSystemId: string,
  logicalId: string,
  resourceType: string,
  mask?: MaskerFn
): Promise<void> {
  const startTime = Date.now();
  const capMs = sdkWaitCapMs('AWS::FSx::FileSystem', this.maxWaitMs);
  const m = maskerOrIdentity(mask);
  const shownId = m(fileSystemId);

  while (Date.now() - startTime < capMs) {
    let fs;
    try {
      fs = await describeDeleteTarget(this, fileSystemId);
    } catch (error) {
      if (error instanceof FileSystemNotFound) return;
      const failure = this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to poll FSx FileSystem ${shownId} deletion: ${m(text)}`,
            resourceType,
            logicalId,
            fileSystemId,
            error instanceof Error ? error : undefined
          )
      );
      if (!isTransientFsxError(error)) throw failure;
      this.logger.debug(
        safeMsg`Transient DescribeFileSystems error while polling ${shownId} — retrying`
      );
      await deadlineRetrySleep(this.pollIntervalMs, failure);
      continue;
    }

    if (fs.lifecycle === 'FAILED') {
      throw this.wrapStatusReasonError(
        mask,
        fs.failure?.Message,
        (text, cause) =>
          new ProvisioningError(
            `FSx FileSystem ${shownId} entered lifecycle state FAILED during deletion: ${text}`,
            resourceType,
            logicalId,
            fileSystemId,
            cause
          )
      );
    }

    this.logger.debug(
      safeMsg`FSx FileSystem ${shownId} state: ${m(fs.lifecycle)}, waiting for deletion...`
    );
    await deadlineSleep(this.pollIntervalMs);
  }

  throw new ProvisioningError(
    `Timed out waiting for FSx FileSystem ${shownId} deletion (${Math.round(capMs / 60000)} min) — verify and delete it manually to stop billing`,
    resourceType,
    logicalId,
    fileSystemId
  );
}
