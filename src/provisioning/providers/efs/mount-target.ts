import type { EFSProvider } from '../efs-provider.js';
import {
  CreateMountTargetCommand,
  DeleteMountTargetCommand,
  DescribeMountTargetsCommand,
  ModifyMountTargetSecurityGroupsCommand,
  MountTargetNotFound,
  type IpAddressType,
} from '@aws-sdk/client-efs';
import { definedAttributes } from '../../attribute-map.js';
import { replayWarn, requireConfigString } from '../../config-shape.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type {
  ResourceCreateResult,
  ResourceUpdateResult,
  CreateContext,
} from '../../../types/resource.js';
import { createMaskedLogSinks, type MaskedLogSinks } from '../../masked-retry-logger.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';
import { readsStatusAgain, waitReads } from '../../status-read-again.js';
import { markDeleteAccepted } from '../../delete-started.js';

export async function updateMountTarget(
  this: EFSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceUpdateResult> {
  log.debug(`Updating EFS MountTarget ${logicalId}: ${physicalId}`);

  const securityGroups = properties['SecurityGroups'] as string[] | undefined;
  if (securityGroups === undefined) {
    log.debug(`No mutable diff for EFS MountTarget ${logicalId}, skipping update`);
    return { physicalId, wasReplaced: false };
  }

  try {
    await this.getClient().send(
      new ModifyMountTargetSecurityGroupsCommand({
        MountTargetId: physicalId,
        SecurityGroups: securityGroups,
      })
    );

    log.debug(`Successfully updated EFS MountTarget ${logicalId}`);

    return { physicalId, wasReplaced: false };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapMaskedError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update EFS MountTarget ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export interface MountTargetCreatePreflight {
  fileSystemId: string;
  subnetId: string;
  securityGroups: string[] | undefined;
  ipAddress: string | undefined;
  ipAddressType: string | undefined;
  ipv6Address: string | undefined;
}

export function mountTargetCreatePreflight(
  this: EFSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): MountTargetCreatePreflight {
  const fileSystemId = properties['FileSystemId'] as string | undefined;
  if (!fileSystemId) {
    throw new ProvisioningError(
      `FileSystemId is required for EFS MountTarget ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const subnetId = properties['SubnetId'] as string | undefined;
  if (!subnetId) {
    throw new ProvisioningError(
      `SubnetId is required for EFS MountTarget ${logicalId}`,
      resourceType,
      logicalId
    );
  }

  const securityGroups = properties['SecurityGroups'] as string[] | undefined;
  const ipAddress = this.optionalMountTargetString(
    properties['IpAddress'],
    'IpAddress',
    logicalId,
    context
  );
  const ipAddressType = this.optionalMountTargetString(
    properties['IpAddressType'],
    'IpAddressType',
    logicalId,
    context
  );
  const ipv6Address = this.optionalMountTargetString(
    properties['Ipv6Address'],
    'Ipv6Address',
    logicalId,
    context
  );

  return { fileSystemId, subnetId, securityGroups, ipAddress, ipAddressType, ipv6Address };
}

export async function createMountTarget(
  this: EFSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  log.debug(`Creating EFS MountTarget ${logicalId}`);

  const { fileSystemId, subnetId, securityGroups, ipAddress, ipAddressType, ipv6Address } =
    mountTargetCreatePreflight.call(this, logicalId, resourceType, properties, context);

  let createdMountTargetId: string | undefined;
  try {
    const response = await this.getMountTargetCreateClient().send(
      new CreateMountTargetCommand({
        FileSystemId: fileSystemId,
        SubnetId: subnetId,
        SecurityGroups: securityGroups,
        ...(ipAddress !== undefined ? { IpAddress: ipAddress } : {}),
        ...(ipAddressType !== undefined ? { IpAddressType: ipAddressType as IpAddressType } : {}),
        ...(ipv6Address !== undefined ? { Ipv6Address: ipv6Address } : {}),
      })
    );

    const mountTargetId = response.MountTargetId!;
    createdMountTargetId = mountTargetId;
    reportCreatedResource(logicalId, resourceType, mountTargetId);
    log.debug(
      `Created EFS MountTarget ${logicalId}: ${mountTargetId}, waiting for available state`
    );

    await this.waitForMountTargetAvailable(mountTargetId, logicalId, resourceType, log);

    log.debug(`Successfully created EFS MountTarget ${logicalId}: ${mountTargetId}`);

    return {
      physicalId: mountTargetId,
      attributes: definedAttributes({ IpAddress: response.IpAddress }),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown =
      error instanceof ProvisioningError
        ? error
        : this.wrapMaskedError(
            log,
            error,
            (text) =>
              new ProvisioningError(
                `Failed to create EFS MountTarget ${logicalId}: ${text}`,
                resourceType,
                logicalId,
                undefined,
                cause
              )
          );
    if (createdMountTargetId) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdMountTargetId);
    }
    throw thrown;
  }
}

export function optionalMountTargetString(
  this: EFSProvider,
  value: unknown,
  key: 'IpAddress' | 'IpAddressType' | 'Ipv6Address',
  logicalId: string,
  context: CreateContext | undefined
): string | undefined {
  let read: string;
  try {
    read = requireConfigString(
      value,
      '',
      `AWS::EFS::MountTarget ${key}`,
      replayWarn(this.logger, context)
    );
  } catch (error) {
    throw new ProvisioningError(
      `EFS MountTarget ${logicalId}: ${describeAwsFailure(error).detail}`,
      'AWS::EFS::MountTarget',
      logicalId,
      undefined,
      error instanceof Error ? error : undefined
    );
  }
  return read === '' ? undefined : read;
}

export async function waitForMountTargetAvailable(
  this: EFSProvider,
  mountTargetId: string,
  logicalId: string,
  resourceType: string,
  log: MaskedLogSinks
): Promise<void> {
  const pollIntervalMs = 5000;
  const maxWaitMs = sdkWaitCapMs('AWS::EFS::MountTarget', 120000);
  const startTime = Date.now();

  const reads = waitReads(log, `MountTarget ${mountTargetId}`, 'ends-on-interrupt');
  while (Date.now() - startTime < maxWaitMs) {
    const response = await reads.next(() =>
      this.getClient().send(new DescribeMountTargetsCommand({ MountTargetId: mountTargetId }))
    );

    const mountTarget = response?.MountTargets?.[0];
    if (mountTarget?.LifeCycleState === 'available') {
      return;
    }

    log.debug(
      `MountTarget ${mountTargetId} state: ${mountTarget?.LifeCycleState ?? 'unknown'}, waiting...`
    );

    await deadlineSleep(pollIntervalMs);
  }

  throw new ProvisioningError(
    `Timed out waiting for EFS MountTarget ${mountTargetId} to become available (120s)${reads.note()}`,
    resourceType,
    logicalId,
    mountTargetId
  );
}

export async function deleteMountTarget(
  this: EFSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting EFS MountTarget ${logicalId}: ${physicalId}`);

  try {
    await this.getClient().send(
      new DeleteMountTargetCommand({
        MountTargetId: physicalId,
      })
    );

    await this.waitForMountTargetDeleted(physicalId, logicalId);

    this.logger.debug(`Successfully deleted EFS MountTarget ${logicalId}`);
  } catch (error) {
    if (error instanceof MountTargetNotFound) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`EFS MountTarget ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
    throw this.wrapDeleteError(
      log,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete EFS MountTarget ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function waitForMountTargetDeleted(
  this: EFSProvider,
  mountTargetId: string,
  logicalId: string
): Promise<void> {
  const pollIntervalMs = 5000;
  const maxWaitMs = sdkWaitCapMs('AWS::EFS::MountTarget', 120000);
  const startTime = Date.now();
  let unread: unknown;

  while (Date.now() - startTime < maxWaitMs) {
    try {
      const response = await this.getClient().send(
        new DescribeMountTargetsCommand({
          MountTargetId: mountTargetId,
        })
      );

      unread = undefined;
      const mountTarget = response.MountTargets?.[0];
      if (!mountTarget) {
        return;
      }

      this.logger.debug(
        `MountTarget ${mountTargetId} state: ${mountTarget.LifeCycleState ?? 'unknown'}, waiting for deletion...`
      );
    } catch (error) {
      if (error instanceof MountTargetNotFound) {
        return;
      }
      if (!readsStatusAgain(error, this.logger, `EFS MountTarget ${logicalId}`)) {
        throw markDeleteAccepted(error);
      }
      unread = error;
    }

    await deadlineSleep(pollIntervalMs);
  }

  if (unread !== undefined) throw markDeleteAccepted(unread);
  this.logger.warn(
    `Timed out waiting for EFS MountTarget ${mountTargetId} deletion for ${logicalId} (120s)`
  );
}
