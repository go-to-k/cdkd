import type { S3TablesProvider } from '../s3-tables-provider.js';
import { halfTimeoutWaitCapMs } from '../../resource-timeout-registry.js';
import {
  CreateNamespaceCommand,
  DeleteNamespaceCommand,
  ListNamespacesCommand,
  NotFoundException,
} from '@aws-sdk/client-s3tables';
import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { S3_TABLES_CHILD_GONE_MAX_WAIT_MS, S3_TABLES_CHILD_GONE_POLL_MS } from './table.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markNotGone } from '../../not-gone.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { compositeIdFormatMessage, packCompositeId } from '../../composite-id.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import { S3_TABLES_NAMESPACE_ID_FORMAT } from './shared.js';

export function createNamespacePreflight(
  this: S3TablesProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): { tableBucketARN: string; namespaceName: string; physicalId: string } {
  const tableBucketARN = properties['TableBucketARN'] as string | undefined;
  if (!tableBucketARN) {
    throw new ProvisioningError(
      `TableBucketARN is required for S3 Tables Namespace ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const rawNs = properties['Namespace'];
  let namespaceName: string | undefined;
  if (Array.isArray(rawNs) && rawNs.length > 0 && typeof rawNs[0] === 'string') {
    namespaceName = rawNs[0];
  } else if (typeof rawNs === 'string' && rawNs.length > 0) {
    namespaceName = rawNs;
  }
  if (!namespaceName) {
    throw new ProvisioningError(
      `Namespace is required for S3 Tables Namespace ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const physicalId = packCompositeId(
    resourceType,
    logicalId,
    [
      { name: 'tableBucketARN', value: tableBucketARN },
      { name: 'namespace', value: namespaceName },
    ],
    {
      maskSecrets: context?.maskSecrets,
      ...(context?.replayingState === true && {
        onRefusal: (message: string) => this.logger.warn(message),
      }),
    }
  );
  return { tableBucketARN, namespaceName, physicalId };
}

export async function createNamespace(
  this: S3TablesProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating S3 Tables Namespace ${logicalId}`);

  const { tableBucketARN, namespaceName, physicalId } = createNamespacePreflight.call(
    this,
    logicalId,
    resourceType,
    properties,
    context
  );

  try {
    await this.getCreateClient().send(
      new CreateNamespaceCommand({
        tableBucketARN,
        namespace: [namespaceName],
      })
    );

    this.logger.debug(`Successfully created S3 Tables Namespace ${logicalId}: ${physicalId}`);

    return {
      physicalId,
      attributes: {},
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create S3 Tables Namespace ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function deleteNamespace(
  this: S3TablesProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting S3 Tables Namespace ${logicalId}: ${physicalId}`);

  const [tableBucketARN, namespaceName] = physicalId.split('|');
  if (!tableBucketARN || !namespaceName) {
    throw new ProvisioningError(
      compositeIdFormatMessage(S3_TABLES_NAMESPACE_ID_FORMAT, logicalId, physicalId),
      resourceType,
      logicalId,
      physicalId
    );
  }

  try {
    await this.getClient().send(
      new DeleteNamespaceCommand({
        tableBucketARN,
        namespace: namespaceName,
      })
    );
  } catch (error) {
    if (error instanceof NotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`S3 Tables Namespace ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete S3 Tables Namespace ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
    // Delete classifiers read `NotFound` text as "already deleted"; only the typed not-found above
    // means gone.
    throw error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
  }
  await waitForGoneAfterDelete({
    what: safeMsg`S3 Tables Namespace ${physicalId}`,
    resourceType,
    describe: () => namespaceStillListed.call(this, tableBucketARN, namespaceName),
    consequence:
      "Its table bucket's delete may be refused as not empty while the namespace is still listed; run the destroy again once it is gone.",
    logger: this.logger,
    pollIntervalMs: S3_TABLES_CHILD_GONE_POLL_MS,
    maxWaitMs: halfTimeoutWaitCapMs(resourceType, S3_TABLES_CHILD_GONE_MAX_WAIT_MS),
  });
  this.logger.debug(`Successfully deleted S3 Tables Namespace ${logicalId}`);
}

async function namespaceStillListed(
  this: S3TablesProvider,
  tableBucketARN: string,
  namespaceName: string
): Promise<string | undefined> {
  let continuationToken: string | undefined;
  try {
    do {
      const page = await this.getClient().send(
        new ListNamespacesCommand({ tableBucketARN, prefix: namespaceName, continuationToken })
      );
      if ((page.namespaces ?? []).some((ns) => ns.namespace?.[0] === namespaceName)) {
        return 'listed';
      }
      continuationToken = page.continuationToken;
    } while (continuationToken);
  } catch (error) {
    if (error instanceof NotFoundException) return undefined;
    throw error;
  }
  return undefined;
}
