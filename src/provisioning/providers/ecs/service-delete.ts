import { isDeepStrictEqual } from 'node:util';
import { scalarText } from '../../comparable-scalars.js';
import type { ECSProvider } from '../ecs-provider.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { holderShown, survivingHolderOfPhysicalId } from '../../surviving-holders.js';
import {
  UpdateServiceCommand,
  DeleteServiceCommand,
  DescribeServicesCommand,
  TagResourceCommand,
  UntagResourceCommand,
  type Tag,
} from '@aws-sdk/client-ecs';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markDeleteAccepted, markDeleteStarted } from '../../delete-started.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { logicalIdShown } from '../../composite-id.js';
import { planTagDiff, tagPlanWarning } from '../../tag-list.js';
import type { ResourceDeleteResult } from '../../../types/resource.js';
import { maskerOrIdentity, type MaskedLogSinks } from '../../masked-retry-logger.js';
import { commandHole } from '../../../utils/pasteable-command.js';
import { resolvedResourceTimeoutMs } from '../../resource-timeout-registry.js';
import {
  isRedactedRecordedValue,
  redactedDeleteAddressSkip,
} from '../../redacted-delete-address.js';
import {
  clusterNameFromServiceArn,
  serviceInactiveWait,
  markNotGoneOnNotFoundClass,
} from './shared.js';
import { readsStatusAgain } from '../../status-read-again.js';

export async function deleteService(
  this: ECSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  this.logger.debug(`Deleting ECS service ${logicalId}: ${physicalId}`);
  const client = this.getClient();

  // CreateService can return an existing service, so two records may share it; do not delete one
  // that a surviving record holds.
  const holder = isRedactedRecordedValue(properties?.['Cluster'])
    ? undefined
    : survivingHolderOfPhysicalId(resourceType, logicalId, physicalId, (record) =>
        isDeepStrictEqual(
          scalarText(record.properties?.['Cluster']),
          scalarText(properties?.['Cluster'])
        )
      );
  if (holder !== undefined) {
    this.logger.info(
      safeMsg`ECS service ${logicalId}: ${holderShown(holder[0])} names the same service, so it was left in place`
    );
    return;
  }

  // A redacted Cluster must not be used: a miss would read as already deleted.
  const recordedCluster = properties?.['Cluster'];
  let cluster: string | undefined;
  if (isRedactedRecordedValue(recordedCluster)) {
    cluster = clusterNameFromServiceArn(physicalId);
    if (cluster === undefined) {
      const skip = redactedDeleteAddressSkip(
        this.logger,
        logicalId,
        'ECS service',
        ['Cluster'],
        context
      );
      if (skip) return skip;
    }
  } else {
    cluster = recordedCluster as string | undefined;
  }
  let stripped = false;
  let alreadyDeleted = false;

  try {
    try {
      await client.send(
        new UpdateServiceCommand({
          cluster,
          service: physicalId,
          desiredCount: 0,
        })
      );
      const recordedCount = properties?.['DesiredCount'];
      stripped = !(recordedCount === 0 || recordedCount === '0');
      this.logger.debug(`Scaled down ECS service ${physicalId} to 0`);
    } catch (error) {
      if (this.isServiceNotFoundException(error)) {
        const clientRegion = await client.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(
          `ECS service ${physicalId} not found during scale down, skipping deletion`
        );
        // NOT ACTIVE is not gone: the service may be DRAINING, so still wait for INACTIVE before
        // dependents are deleted.
        if (!this.isServiceNotActiveException(error)) return;
        alreadyDeleted = true;
      } else {
        throw error;
      }
    }

    if (!alreadyDeleted) {
      await client.send(
        new DeleteServiceCommand({
          cluster,
          service: physicalId,
          force: true,
        })
      );
      this.logger.debug(`Successfully deleted ECS service ${logicalId}`);
    }
  } catch (error) {
    if (this.isServiceNotFoundException(error)) {
      const clientRegion = await client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`ECS service ${physicalId} not found, skipping deletion`);
      if (!this.isServiceNotActiveException(error)) return;
    } else {
      const cause = error instanceof Error ? error : undefined;
      const wrapped = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete ECS service ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // A missing cluster means the service is gone; other NotFound classes (e.g.
      // `NamespaceNotFoundException`) do not.
      const failure = this.isClusterNotFoundException(error)
        ? wrapped
        : markNotGoneOnNotFoundClass(error, wrapped);
      throw stripped ? markDeleteStarted(failure) : failure;
    }
  }

  await this.waitForServiceInactive(logicalId, physicalId, cluster, resourceType);
}

/**
 * Runs even under `--no-wait`. A timeout must throw, not warn, or dependents are deleted while the
 * service is still DRAINING.
 */
export async function waitForServiceInactive(
  this: ECSProvider,
  logicalId: string,
  physicalId: string,
  cluster: string | undefined,
  resourceType: string
): Promise<void> {
  const client = this.getClient();
  const maxWaitSeconds = Math.max(
    600,
    (resolvedResourceTimeoutMs('AWS::ECS::Service') ?? 0) / 1000
  );
  const deadline = serviceInactiveWait.now() + maxWaitSeconds * 1000;
  let delay = 2_000;
  let lastStatus = 'unknown';
  for (;;) {
    try {
      const out = await client.send(
        new DescribeServicesCommand({ cluster, services: [physicalId] })
      );
      if ((out?.failures ?? []).some((failure) => failure.reason === 'MISSING')) return;
      const status = out?.services?.[0]?.status;
      if (status === 'INACTIVE') return;
      lastStatus = status ?? 'unknown';
    } catch (error) {
      if (this.isClusterNotFoundException(error)) return;
      if (!readsStatusAgain(error, this.logger, `ECS service ${logicalId}`)) {
        const readFailure = new ProvisioningError(
          `Failed to confirm ECS service ${logicalId} deletion: ${error instanceof Error ? error.name : 'unknown error'}`,
          resourceType,
          logicalId,
          physicalId,
          error instanceof Error ? error : undefined
        );
        throw markDeleteAccepted(readFailure);
      }
    }
    if (serviceInactiveWait.now() >= deadline) {
      throw markNonRetryable(
        markDeleteAccepted(
          new ProvisioningError(
            `ECS service ${logicalIdShown(logicalId)} was deleted but did not reach INACTIVE within ${maxWaitSeconds}s (last status: ${lastStatus}). Re-run once the service is INACTIVE, or raise the limit with --resource-timeout AWS::ECS::Service=${commandHole('duration')}.`,
            resourceType,
            logicalId,
            physicalId
          )
        )
      );
    }
    await serviceInactiveWait.sleep(delay);
    delay = Math.min(delay * 2, 10_000);
  }
}

export async function getServiceAttribute(
  this: ECSProvider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  const client = this.getClient();

  const response = await client.send(
    new DescribeServicesCommand({
      cluster: clusterNameFromServiceArn(physicalId),
      services: [physicalId],
    })
  );
  const service = response.services?.[0];
  if (!service) return undefined;

  switch (attributeName) {
    case 'ServiceArn':
      return service.serviceArn;
    case 'Name':
      return service.serviceName;
    default:
      return undefined;
  }
}

export async function applyTagDiff(
  this: ECSProvider,
  resourceArn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  log: MaskedLogSinks
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    log.warn(tagWarning);
  }
  const tagsToAdd: Tag[] = [...plan.set].map(([key, value]) => ({ key, value }));
  const tagsToRemove = plan.remove;

  if (tagsToRemove.length > 0) {
    await this.getClient().send(new UntagResourceCommand({ resourceArn, tagKeys: tagsToRemove }));
    log.debug(`Removed ${tagsToRemove.length} tag(s) from ECS resource ${resourceArn}`);
  }
  if (tagsToAdd.length > 0) {
    await this.getClient().send(new TagResourceCommand({ resourceArn, tags: tagsToAdd }));
    log.debug(`Added/updated ${tagsToAdd.length} tag(s) on ECS resource ${resourceArn}`);
  }
}
