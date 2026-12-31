import type { EFSProvider } from '../efs-provider.js';
import {
  CreateFileSystemCommand,
  DeleteFileSystemCommand,
  DescribeFileSystemsCommand,
  FileSystemNotFound,
  FileSystemAlreadyExists,
  type CreateFileSystemCommandInput,
  type FileSystemDescription,
  type PerformanceMode,
  type ThroughputMode,
} from '@aws-sdk/client-efs';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  earliestDefined,
  noteTokenCreated,
  reserveStackCreateToken,
  type StackCreateToken,
} from '../create-token-ledger.js';
import { sendTokenCreate } from '../create-token-send.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  isAmbiguousOutcomeError,
  isThrottlingError,
  isTransientServerError,
  markNonRetryable,
  markReplayMayCollide,
} from '../../../deployment/retryable-errors.js';
import type { ResourceCreateResult } from '../../../types/resource.js';
import { type MaskedLogSinks } from '../../masked-retry-logger.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { withPasteableAwsProfile } from '../../../utils/pasteable-aws-profile.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { earliestOwnCreationTime, serverClockReading, withServerClock } from '../server-clock.js';
import { continueAfterDeadline, deadlineSleep } from '../../../deployment/resource-deadline.js';
import { waitReads } from '../../status-read-again.js';

export async function warnOfPreLedgerHolder(
  this: EFSProvider,
  logicalId: string,
  base: string,
  log: MaskedLogSinks
): Promise<void> {
  try {
    const response = await this.getClient().send(
      new DescribeFileSystemsCommand({ CreationToken: base })
    );
    for (const holder of response.FileSystems ?? []) {
      if (holder.LifeCycleState === 'deleting' || holder.LifeCycleState === 'deleted') continue;
      log.warn(
        safeMsg`EFS file system ${holder.FileSystemId ?? '<unknown id>'} holds the creation token cdkd versions without a create-token ledger sent for ${logicalId}, and this create does not take it over. It was kept by an earlier destroy or replacement, or left by an interrupted create of an earlier cdkd version. It may hold data: inspect it before deleting it.`
      );
    }
  } catch (error) {
    log.debug(
      safeMsg`Could not look up an EFS file system an earlier cdkd version created for ${logicalId}: ${
        describeAwsFailure(error).detail
      }`
    );
  }
}

export async function fileSystemsByCreationToken(
  this: EFSProvider,
  resourceType: string,
  token: string
): Promise<string[]> {
  if (resourceType !== 'AWS::EFS::FileSystem') {
    throw new Error(`${resourceType} takes no create token`);
  }
  const response = await this.getClient().send(
    new DescribeFileSystemsCommand({ CreationToken: token })
  );
  const ids: string[] = [];
  for (const holder of response.FileSystems ?? []) {
    if (holder.LifeCycleState === 'deleting' || holder.LifeCycleState === 'deleted') continue;
    if (holder.FileSystemId === undefined) {
      throw new Error('DescribeFileSystems answered a file system with no FileSystemId');
    }
    ids.push(holder.FileSystemId);
  }
  return ids;
}

export async function createFileSystem(
  this: EFSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  log.debug(`Creating EFS FileSystem ${logicalId}`);

  // CreationToken (max 64 chars) must be retry-stable, stack-scoped and new on replacement: hash
  // only create-only inputs.
  const reservation = await reserveStackCreateToken({
    logicalId,
    resourceType,
    immutableInputs: [
      properties['AvailabilityZoneName'],
      properties['Encrypted'],
      properties['KmsKeyId'],
      properties['PerformanceMode'],
    ],
    maxLength: 64,
  });
  const creationToken = reservation.value;
  if (reservation.ledgerStartedThisDeploy) {
    await this.warnOfPreLedgerHolder(logicalId, reservation.base, log);
  }

  const tags = properties['FileSystemTags'] as Array<{ Key: string; Value: string }> | undefined;

  let fileSystemId: string | undefined;
  let fileSystemLeftBehind = false;

  try {
    const created = await this.sendCreateFileSystem(logicalId, resourceType, reservation, {
      CreationToken: creationToken,
      Encrypted: properties['Encrypted'] as boolean | undefined,
      KmsKeyId: properties['KmsKeyId'] as string | undefined,
      PerformanceMode: properties['PerformanceMode'] as PerformanceMode | undefined,
      ThroughputMode: properties['ThroughputMode'] as ThroughputMode | undefined,
      ProvisionedThroughputInMibps: properties['ProvisionedThroughputInMibps'] as
        | number
        | undefined,
      AvailabilityZoneName: properties['AvailabilityZoneName'] as string | undefined,
      Tags: tags?.map((t) => ({ Key: t.Key, Value: t.Value })),
    });

    fileSystemId = created.fileSystemId;
    noteTokenCreated(creationToken, resourceType, fileSystemId);
    reportCreatedResource(logicalId, resourceType, fileSystemId);

    const available = await this.waitForFileSystemAvailable(
      fileSystemId,
      logicalId,
      resourceType,
      log
    );
    const arn = created.arn ?? available.FileSystemArn;

    // EFS rejects these calls while the file system is still creating, so they must run after the
    // wait.
    await this.applyLifecyclePolicies(fileSystemId, properties['LifecyclePolicies'], log);
    await this.applyBackupPolicy(fileSystemId, properties['BackupPolicy'], log);
    await this.applyFileSystemPolicy(
      fileSystemId,
      properties['FileSystemPolicy'],
      properties['BypassPolicyLockoutSafetyCheck'],
      log
    );
    await this.applyFileSystemProtection(fileSystemId, properties['FileSystemProtection'], log);

    log.debug(`Successfully created EFS FileSystem ${logicalId}: ${fileSystemId}`);
    this.unconfirmedCreationTokens.delete(creationToken);

    return {
      physicalId: fileSystemId,
      attributes: {
        Arn: arn,
        FileSystemId: fileSystemId,
      },
    };
  } catch (error) {
    if (fileSystemId !== undefined) {
      markAuxiliaryFailure(error, logicalId);
      try {
        const fileSystemIdNow = fileSystemId;
        await continueAfterDeadline(async () => {
          await this.getClient().send(
            new DeleteFileSystemCommand({ FileSystemId: fileSystemIdNow })
          );
          this.unconfirmedCreationTokens.delete(creationToken);
          retractCreatedResource(logicalId, resourceType, fileSystemIdNow);
          log.debug(`Rolled back partially-created EFS FileSystem ${fileSystemIdNow}`);
        });
      } catch (cleanupError) {
        fileSystemLeftBehind = true;
        const cleanupFailure = describeAwsFailure(cleanupError);
        const cleanupHead = `Failed to roll back partially-created EFS FileSystem ${fileSystemId}: `;
        if (cleanupFailure.redacted) log.debug(`${cleanupHead}${cleanupFailure.detail}`);
        log.warn(`${cleanupHead}${cleanupFailure.summary}`);
      }
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown =
      error instanceof ProvisioningError
        ? error
        : this.wrapMaskedError(
            log,
            error,
            (text) =>
              new ProvisioningError(
                `Failed to create EFS FileSystem ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                undefined,
                cause
              )
          );
    if (fileSystemLeftBehind && fileSystemId !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, fileSystemId);
    }
    throw thrown;
  }
}

/**
 * Adopt a live holder only if this create may have made it and its CreationTime (AWS clock) is not
 * before the first send, less clock skew.
 */
export async function sendCreateFileSystem(
  this: EFSProvider,
  logicalId: string,
  resourceType: string,
  reservation: StackCreateToken,
  input: CreateFileSystemCommandInput & { CreationToken: string }
): Promise<{ fileSystemId: string; arn: string | undefined }> {
  const token = input.CreationToken;
  const sentAt = Date.now();
  const earlierSentAt = earliestDefined(
    this.unconfirmedCreationTokens.get(token),
    reservation.earlierFirstSentAt
  );
  const firstSentAt = earlierSentAt ?? sentAt;
  const command = withServerClock(new CreateFileSystemCommand(input));
  try {
    const response = await sendTokenCreate(token, () => this.getClient().send(command));
    if (!response.FileSystemId) {
      throw new ProvisioningError(
        `EFS CreateFileSystem for ${logicalId} returned no FileSystemId`,
        resourceType,
        logicalId
      );
    }
    // EFS may answer a reused token with success, returning a file system this create did not
    // make.
    const createdAt = response.CreationTime?.getTime();
    if (
      createdAt === undefined ||
      createdAt < earliestOwnCreationTime(firstSentAt, serverClockReading(command))
    ) {
      throw markNonRetryable(
        new ProvisioningError(
          this.foreignHolderMessage(
            logicalId,
            token,
            response.FileSystemId,
            createdAt === undefined
              ? ' The create answered with no creation time, so cdkd cannot tell whether this deploy made it.'
              : ' The create answered with it, but it predates this create.'
          ),
          resourceType,
          logicalId
        )
      );
    }
    this.unconfirmedCreationTokens.set(token, firstSentAt);
    return { fileSystemId: response.FileSystemId, arn: response.FileSystemArn };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const alreadyExists =
      error instanceof FileSystemAlreadyExists ||
      (error as { name?: string } | undefined)?.name === 'FileSystemAlreadyExists';
    if (!alreadyExists) {
      if (isAmbiguousOutcomeError(error)) {
        this.unconfirmedCreationTokens.set(token, firstSentAt);
      }
      throw error;
    }
    const named = (error as { FileSystemId?: unknown }).FileSystemId;
    const holderId = typeof named === 'string' && named !== '' ? named : undefined;
    const attempts = (error as { $metadata?: { attempts?: unknown } }).$metadata?.attempts;
    const sdkReplayed = typeof attempts === 'number' && attempts > 1;

    let holder: FileSystemDescription | undefined;
    let holderUnreadable: string | undefined;
    if (holderId !== undefined) {
      try {
        const described = await this.getClient().send(
          new DescribeFileSystemsCommand({ FileSystemId: holderId })
        );
        holder = described.FileSystems?.[0];
      } catch (describeError) {
        if (
          describeError instanceof FileSystemNotFound ||
          (describeError as { name?: string } | undefined)?.name === 'FileSystemNotFound' ||
          isTransientServerError(describeError) ||
          isThrottlingError(describeError)
        ) {
          throw markReplayMayCollide(error);
        }
        holderUnreadable = describeAwsFailure(describeError).summary;
      }
    }

    if (holder?.LifeCycleState === 'deleting' || holder?.LifeCycleState === 'deleted') {
      throw markReplayMayCollide(error);
    }

    const createdAt = holder?.CreationTime?.getTime();
    const madeAfterFirstSend =
      createdAt !== undefined &&
      createdAt >= earliestOwnCreationTime(firstSentAt, serverClockReading(command));
    if (
      holderId !== undefined &&
      (earlierSentAt !== undefined || sdkReplayed) &&
      madeAfterFirstSend
    ) {
      this.logger.debug(
        safeMsg`EFS CreateFileSystem for ${logicalId} was a replay of this stack's own earlier create; using ${holderId}`
      );
      this.unconfirmedCreationTokens.set(token, firstSentAt);
      return { fileSystemId: holderId, arn: holder?.FileSystemArn };
    }

    this.unconfirmedCreationTokens.delete(token);
    const why =
      holderUnreadable !== undefined
        ? ` cdkd could not read it back (${holderUnreadable}), so it cannot tell whether this deploy made it.`
        : '';
    throw markNonRetryable(
      new ProvisioningError(
        this.foreignHolderMessage(logicalId, token, holderId, why),
        resourceType,
        logicalId,
        undefined,
        error instanceof Error ? error : undefined
      )
    );
  }
}

/** Word this so no name-collision classifier matches it. */
export function foreignHolderMessage(
  this: EFSProvider,
  logicalId: string,
  token: string,
  holderId: string | undefined,
  why: string
): string {
  return `EFS refused CreateFileSystem for ${logicalId}: the creation token cdkd derives for this stack's file system (${token}) is held by file system ${holderId ?? '(not named by EFS)'}, which is NOT recorded in cdkd state and was not created by this deploy.${why} It is not one this deploy, or an interrupted earlier deploy of this stack, made: it was created under this token by an earlier cdkd version, or a completed deploy recorded it and cdkd later let go of it, and it may hold data. Inspect it with: ${withPasteableAwsProfile('aws efs describe-file-systems')} --creation-token ${token} -- then import it into this stack, or delete it once you are sure its data is not needed, and deploy again.`;
}

export async function waitForFileSystemAvailable(
  this: EFSProvider,
  fileSystemId: string,
  logicalId: string,
  resourceType: string,
  log: MaskedLogSinks
): Promise<FileSystemDescription> {
  const pollIntervalMs = 2000;
  const maxWaitMs = sdkWaitCapMs('AWS::EFS::FileSystem', 60000);
  const startTime = Date.now();

  const reads = waitReads(log, `FileSystem ${fileSystemId}`, 'ends-on-interrupt');
  while (Date.now() - startTime < maxWaitMs) {
    const response = await reads.next(() =>
      this.getClient().send(new DescribeFileSystemsCommand({ FileSystemId: fileSystemId }))
    );
    const fs = response?.FileSystems?.[0];
    if (fs?.LifeCycleState === 'available') {
      return fs;
    }
    log.debug(`FileSystem ${fileSystemId} state: ${fs?.LifeCycleState ?? 'unknown'}, waiting...`);
    await deadlineSleep(pollIntervalMs);
  }

  throw new ProvisioningError(
    `Timed out waiting for EFS FileSystem ${fileSystemId} to become available (60s)${reads.note()}`,
    resourceType,
    logicalId,
    fileSystemId
  );
}
