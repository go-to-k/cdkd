import type { LogsLogGroupProvider } from '../logs-loggroup-provider.js';
import {
  DeleteLogGroupCommand,
  DescribeLogGroupsCommand,
  PutLogGroupDeletionProtectionCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudwatch-logs';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { markNotGone } from '../../not-gone.js';
import {
  deleteWithProtectionCompensation,
  logGroupProtectionSite,
  observeThenDisableProtection,
  protectionFlipKey,
  type ProtectionFlipRecord,
} from '../deletion-protection-compensation.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  assertRecordedIdentity,
  recordedIdentityId,
  RecordedIdentityError,
} from '../../recorded-identity.js';
import { logGroupIdentityToken, type LogGroupIdentityRead } from './shared.js';
import { deniedIdentityReadRefusal } from '../../identity-read-denied.js';
import { lateLogDeliveryWindowEnd, mayHaveWindow } from '../../lambda-late-log-delivery.js';
import { getAccountInfo } from '../../../deployment/intrinsic-function-resolver.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

export async function deleteImpl(
  this: LogsLogGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  await deleteWithProtectionCompensation({
    registry: this.protectionFlips,
    key: protectionFlipKey(resourceType, physicalId, context?.expectedRegion),
    run: (flip) => this.deleteOnce(logicalId, physicalId, resourceType, context, flip),
    compensation: {
      logicalId,
      physicalId,
      logger: this.logger,
      site: logGroupProtectionSite(physicalId, context?.expectedRegion),
      reEnable: async () => {
        await this.logsClient.send(
          new PutLogGroupDeletionProtectionCommand({
            logGroupIdentifier: physicalId,
            deletionProtectionEnabled: true,
          })
        );
      },
    },
  });
}

export async function deleteOnce(
  this: LogsLogGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  flip: ProtectionFlipRecord
): Promise<void> {
  this.logger.debug(`Deleting log group ${logicalId}: ${physicalId}`);

  // An unlisted group may only be listing lag: still delete by name, and treat only the typed
  // not-found as gone.
  let identityRead: LogGroupIdentityRead | undefined;
  if (recordedIdentityId(resourceType, context) !== undefined) {
    const read = async () => {
      identityRead = await this.readIdentityIfExists(physicalId);
      return identityRead;
    };
    try {
      const first = await read();
      if (first !== undefined) {
        await assertRecordedIdentity({
          label: 'log group',
          resourceType,
          logicalId,
          physicalId,
          liveId: logGroupIdentityToken(first),
          reread: async () => {
            const again = await read();
            return again === undefined ? undefined : logGroupIdentityToken(again);
          },
          context,
          recreatedBy: 'for example Lambda writing to its /aws/lambda/<function> group',
        });
      }
    } catch (error) {
      if (error instanceof RecordedIdentityError) throw error;
      throw (
        deniedIdentityReadRefusal(error, {
          label: 'log group',
          permission: 'logs:DescribeLogGroups',
          resourceType,
          logicalId,
          physicalId,
          context,
        }) ?? this.wrapDeleteError(logicalId, physicalId, resourceType, context, error)
      );
    }
  }

  if (context?.removeProtection === true) {
    try {
      await observeThenDisableProtection({
        flip,
        logger: this.logger,
        physicalId,
        mask: context?.maskSecrets,
        guardName: 'DeletionProtectionEnabled',
        observe: async () => {
          if (identityRead !== undefined) return identityRead.deletionProtectionEnabled;
          const resp = await this.logsClient.send(
            new DescribeLogGroupsCommand({ logGroupNamePrefix: physicalId })
          );
          const found = resp.logGroups?.find((g) => g.logGroupName === physicalId);
          return found?.deletionProtectionEnabled === true;
        },
        disable: async () => {
          await this.logsClient.send(
            new PutLogGroupDeletionProtectionCommand({
              logGroupIdentifier: physicalId,
              deletionProtectionEnabled: false,
            })
          );
        },
      });
      this.logger.debug(
        `Disabled DeletionProtectionEnabled on log group ${logicalId} before delete`
      );
    } catch (flipError) {
      this.logger.debug(
        maskerOrIdentity(context?.maskSecrets)(
          `Could not disable DeletionProtectionEnabled on ${physicalId}: ${describeAwsFailure(flipError).detail}`
        )
      );
    }
  }

  try {
    await this.logsClient.send(new DeleteLogGroupCommand({ logGroupName: physicalId }));
    flip.deleteAccepted = true;
    this.logger.debug(`Successfully deleted log group ${logicalId}`);
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      const clientRegion = await this.logsClient.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logGoneOnDelete(logicalId, physicalId, context);
      await this.deleteAgainIfLateLambdaLogsReturn(logicalId, physicalId, context);
      return;
    }
    throw this.wrapDeleteError(logicalId, physicalId, resourceType, context, error);
  }
  await this.deleteAgainIfLateLambdaLogsReturn(logicalId, physicalId, context);
}

/**
 * Late invocation logs can make Lambda recreate the group. Delete it again only if it has no
 * retention or KMS key; otherwise it is another owner's.
 */
export async function deleteAgainIfLateLambdaLogsReturn(
  this: LogsLogGroupProvider,
  logicalId: string,
  physicalId: string,
  context: DeleteContext | undefined
): Promise<void> {
  let end: number | undefined;
  try {
    const region = await this.logsClient.config.region();
    if (!mayHaveWindow(region, physicalId)) return;
    const { accountId } = await getAccountInfo(region);
    end = lateLogDeliveryWindowEnd(accountId, region, physicalId);
  } catch {
    return;
  }
  if (end === undefined) return;
  const mask = maskerOrIdentity(context?.maskSecrets);
  for (let now = Date.now(); now < end; now = Date.now()) {
    throwIfDeadlineExpired();
    await this.sleep(Math.min(this.lateLogPollMs, end - now));
    try {
      const resp = await this.logsClient.send(
        new DescribeLogGroupsCommand({ logGroupNamePrefix: physicalId })
      );
      const back = resp.logGroups?.find((g) => g.logGroupName === physicalId);
      if (back === undefined) continue;
      if (back.retentionInDays !== undefined || back.kmsKeyId !== undefined) {
        this.logger.warn(
          mask(
            safeMsg`Log group ${physicalId} was created again with a retention or KMS key, so it is not Lambda's late log delivery; left in place`
          )
        );
        return;
      }
      throwIfDeadlineExpired();
      await this.logsClient.send(new DeleteLogGroupCommand({ logGroupName: physicalId }));
      this.logger.debug(
        safeMsg`Log group ${logicalId} came back with its Lambda function's late logs; deleted it again`
      );
    } catch (error) {
      if (error instanceof ResourceNotFoundException) continue;
      const failure = describeAwsFailure(error);
      this.logger.debug(
        mask(safeMsg`Late-log watch of log group ${physicalId}: ${failure.detail}`)
      );
      this.logger.warn(
        mask(
          safeMsg`Log group ${physicalId} may have come back with its Lambda function's late logs: ${failure.summary}`
        )
      );
      return;
    }
  }
}

/**
 * Only the typed not-found means gone; the wrap's class name must not read as already deleted to
 * the delete classifiers.
 */
export function wrapDeleteError(
  this: LogsLogGroupProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context: DeleteContext | undefined,
  error: unknown
): ProvisioningError {
  const cause = error instanceof Error ? error : undefined;
  const thrown = this.wrapCaughtError(
    maskerOrIdentity(context?.maskSecrets),
    error,
    (text) =>
      new ProvisioningError(
        `Failed to delete log group ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        physicalId,
        cause
      )
  );
  return error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
}

export function logGoneOnDelete(
  this: LogsLogGroupProvider,
  logicalId: string,
  physicalId: string,
  context: DeleteContext | undefined
): void {
  if (context?.failedCreateOrphan === true) {
    this.logger.info(
      safeMsg`  Log group ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
    );
  } else {
    this.logger.debug(`Log group ${physicalId} does not exist, skipping deletion`);
  }
}
