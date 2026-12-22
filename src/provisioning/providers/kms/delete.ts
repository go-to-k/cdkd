import type { KMSProvider } from '../kms-provider.js';
import {
  ScheduleKeyDeletionCommand,
  DeleteAliasCommand,
  DescribeKeyCommand,
  KMSInvalidStateException,
  NotFoundException,
} from '@aws-sdk/client-kms';
import { isPendingDeletionKeyState } from './shared.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { detachPipesFromLeavingKey } from '../pipes/key-referent-detach.js';
import { kmsPendingWindowDays } from '../../kms-pending-window.js';

export async function deleteKey(
  this: KMSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Scheduling deletion for KMS Key ${logicalId}: ${physicalId}`);

  // Check the region before any call: a multi-Region key's id also names replicas elsewhere.
  assertRegionMatch(
    await this.getClient().config.region(),
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-delete'
  );

  const pendingWindowInDays = kmsPendingWindowDays(properties);

  // Detach pipes before scheduling deletion: a disabled or pending-deletion key refuses the
  // switch.
  await detachPipesFromLeavingKey(
    physicalId,
    logicalId,
    await this.getClient().config.region(),
    this.logger
  );

  try {
    await this.getClient().send(
      new ScheduleKeyDeletionCommand({
        KeyId: physicalId,
        PendingWindowInDays: pendingWindowInDays,
      })
    );
    this.logger.debug(`Successfully scheduled deletion for KMS Key ${logicalId}`);
  } catch (error) {
    if (error instanceof NotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`KMS Key ${physicalId} does not exist, skipping deletion`);
      return;
    }
    // ScheduleKeyDeletion on an already-scheduled key throws KMSInvalidStateException; treat that
    // key as deleted.
    if (
      error instanceof KMSInvalidStateException &&
      (await keyIsPendingDeletion.call(this, physicalId))
    ) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(
        safeMsg`KMS Key ${physicalId} is already scheduled for deletion, treating it as deleted`
      );
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to schedule deletion for KMS Key ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

async function keyIsPendingDeletion(this: KMSProvider, keyId: string): Promise<boolean> {
  try {
    const { KeyMetadata } = await this.getClient().send(new DescribeKeyCommand({ KeyId: keyId }));
    return isPendingDeletionKeyState(KeyMetadata?.KeyState);
  } catch {
    return false;
  }
}

export async function deleteAlias(
  this: KMSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting KMS Alias ${logicalId}: ${physicalId}`);

  try {
    await this.getClient().send(
      new DeleteAliasCommand({
        AliasName: physicalId,
      })
    );
    this.logger.debug(`Successfully deleted KMS Alias ${logicalId}`);
  } catch (error) {
    if (error instanceof NotFoundException) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`KMS Alias ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete KMS Alias ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
