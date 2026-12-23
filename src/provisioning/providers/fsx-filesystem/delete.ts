import type { FSxFileSystemProvider } from '../fsx-filesystem-provider.js';
import {
  DeleteFileSystemCommand,
  DescribeFileSystemsCommand,
  FileSystemNotFound,
  type DeleteFileSystemOpenZFSOption,
} from '@aws-sdk/client-fsx';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { markNotGone } from '../../not-gone.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';
import { sendDeleteOrJoin } from '../../final-snapshot/in-flight-delete.js';

export async function deleteImpl(
  this: FSxFileSystemProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting FSx FileSystem ${logicalId}: ${physicalId}`);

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
        readStatus: async () =>
          (
            await this.getClient().send(
              new DescribeFileSystemsCommand({ FileSystemIds: [physicalId] })
            )
          ).FileSystems?.[0]?.Lifecycle ?? 'unknown',
        assertRegion: async () =>
          assertRegionMatch(
            await this.getClient().config.region(),
            context?.expectedRegion,
            resourceType,
            logicalId,
            physicalId
          ),
        sleep: deadlineSleep,
        logger: this.logger,
        what: `FSx FileSystem ${logicalId}`,
      }
    );
  } catch (error) {
    if (error instanceof FileSystemNotFound) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      if (context?.failedCreateOrphan === true) {
        this.logger.info(
          safeMsg`  FSx file system ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
        );
      } else {
        this.logger.debug(`FSx FileSystem ${physicalId} does not exist, skipping deletion`);
      }
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete FSx FileSystem ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Delete classifiers read `NotFound` in a message as already deleted; only the typed
    // `FileSystemNotFound` above is.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }

  // A delete timeout must stay a hard error: a lingering file system keeps billing.
  await this.waitForFileSystemDeleted(physicalId, logicalId, resourceType, context?.maskSecrets);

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
