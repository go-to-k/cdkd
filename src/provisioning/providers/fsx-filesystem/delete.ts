import type { FSxFileSystemProvider } from '../fsx-filesystem-provider.js';
import {
  DeleteFileSystemCommand,
  FileSystemNotFound,
  type DeleteFileSystemOpenZFSOption,
} from '@aws-sdk/client-fsx';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { markIfMisreadAsGone } from '../../already-deleted-message.js';
import { markDeleteAccepted, markDeleteStarted } from '../../delete-started.js';
import { markNotGone } from '../../not-gone.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { confirmDeleteMiss } from '../../confirm-delete-miss.js';
import { describeDeleteTarget } from './lifecycle.js';
import { sendDeleteOrJoin } from '../../final-snapshot/in-flight-delete.js';

export async function deleteImpl(
  this: FSxFileSystemProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  const mask = maskerOrIdentity(context?.maskSecrets);
  const shownId = mask(physicalId);
  this.logger.debug(safeMsg`Deleting FSx FileSystem ${logicalId}: ${shownId}`);
  const assertRegion = async () => {
    try {
      assertRegionMatch(
        await this.getClient().config.region(),
        context?.expectedRegion,
        resourceType,
        logicalId,
        physicalId
      );
    } catch (error) {
      throw markDeleteStarted(markNotGone(error));
    }
  };
  const readStatus = async () => (await describeDeleteTarget(this, physicalId)).lifecycle;
  const failure = (error: unknown, action: string) =>
    this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `${action}: ${mask(text)}`,
          resourceType,
          logicalId,
          physicalId,
          error instanceof Error ? error : undefined
        )
    );

  try {
    // Keep the API-default final backup, as CloudFormation does.
    const openZfsOptions = this.toDeleteOpenZFSOptions(properties);
    await sendDeleteOrJoin(
      () =>
        this.getClient().send(
          new DeleteFileSystemCommand({
            FileSystemId: physicalId,
            ...(openZfsOptions && { OpenZFSConfiguration: { Options: openZfsOptions } }),
          })
        ),
      {
        faults: 'any',
        isNotFound: (error) => error instanceof FileSystemNotFound,
        deletingStatuses: ['DELETING'],
        readStatus,
        assertRegion,
        sleep: deadlineSleep,
        logger: this.logger,
        what: `FSx FileSystem ${logicalId}`,
      }
    );
  } catch (error) {
    if (!(error instanceof FileSystemNotFound)) {
      throw markIfMisreadAsGone(
        failure(error, `Failed to delete FSx FileSystem ${logicalId}`),
        error
      );
    }

    const answer = await confirmDeleteMiss(error, {
      logicalId,
      physicalId,
      resourceType,
      shownAs: shownId,
      noun: 'FSx FileSystem',
      deleteCall: 'DeleteFileSystem',
      readCall: 'DescribeFileSystems',
      mask,
      logger: this.logger,
      assertRegion,
      readStatus,
      isNotFound: (readError) => readError instanceof FileSystemNotFound,
      deletingStatuses: ['DELETING'],
      wrap: failure,
    });
    if (answer === 'gone') {
      if (context?.failedCreateOrphan === true) {
        this.logger.info(
          safeMsg`  FSx file system ${shownId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      }
      return;
    }
  }

  // A delete timeout must stay a hard error: a lingering file system keeps billing.
  try {
    await this.waitForFileSystemDeleted(physicalId, logicalId, resourceType, context?.maskSecrets);
    if (context?.expectedRegion) await assertRegion();
  } catch (error) {
    throw markDeleteAccepted(markNotGone(error));
  }

  this.logger.debug(`Successfully deleted FSx FileSystem ${logicalId}`);
}

export function toDeleteOpenZFSOptions(
  this: FSxFileSystemProvider,
  properties: Record<string, unknown> | undefined
): DeleteFileSystemOpenZFSOption[] | undefined {
  if (properties?.['FileSystemType'] !== 'OPENZFS') return undefined;
  const config = properties['OpenZFSConfiguration'];
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return undefined;
  const options = (config as Record<string, unknown>)['Options'];
  if (!Array.isArray(options) || options.length === 0) return undefined;
  return options.map((o) => String(o)) as DeleteFileSystemOpenZFSOption[];
}
