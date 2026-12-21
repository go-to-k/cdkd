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

  // A multi-Region key keeps one id in every Region, so a client in another
  // Region would schedule the deletion of a replica: check before any call.
  assertRegionMatch(
    await this.getClient().config.region(),
    context?.expectedRegion,
    resourceType,
    logicalId,
    physicalId,
    'pre-delete'
  );

  // go-to-k/cdkd#8651: an undeclared window is CloudFormation's 30 days.
  const pendingWindowInDays = kmsPendingWindowDays(properties);

  // go-to-k/cdkd#7603: a pipe of this stack keeping this key as a removed
  // KmsKeyIdentifier is switched to the AWS owned key while the key still
  // works; a disabled or pending-deletion key refuses that switch.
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
    // go-to-k/cdkd#8786: `ScheduleKeyDeletion` on a key whose deletion is
    // already scheduled (out of band, or by an earlier interrupted run) answers
    // `KMSInvalidStateException`. That key is as good as deleted -- KMS deletes
    // it at its `DeletionDate` -- and CloudFormation's delete treats it as gone.
    // Only on that error, so an ordinary delete makes no extra call.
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

/** Whether `DescribeKey` reports the key pending deletion; any failure answers `false`. */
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
