import type { Tag } from '@aws-sdk/client-s3';
import { TagResourceCommand, UntagResourceCommand } from '@aws-sdk/client-s3-control';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { assertRegionMatch } from '../../region-check.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import type { S3DirectoryBucketProvider } from '../s3-directory-bucket-provider.js';
import { desiredConfigurations, configurationRefuser } from './configurations.js';

export async function update(
  this: S3DirectoryBucketProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  // The tag ARN takes the S3 client's region but is sent through S3 Control, so check both.
  if (context?.expectedRegion) {
    for (const clientRegion of [
      await this.s3Client.config.region(),
      await this.getS3ControlClient().config.region(),
    ]) {
      assertRegionMatch(
        clientRegion,
        context.expectedRegion,
        resourceType,
        logicalId,
        physicalId,
        'pre-update'
      );
    }
  }
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const configs = desiredConfigurations(
    properties,
    configurationRefuser(resourceType, logicalId, physicalId)
  );
  try {
    const plan = planTagDiff(previousProperties['Tags'], properties['Tags']);
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(tagWarning);
    }
    const removedKeys = plan.remove;
    const tagsToApply: Tag[] = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
    if (removedKeys.length > 0 || tagsToApply.length > 0) {
      const accountId = await this.getAccountId();
      const resourceArn = await this.buildBucketArn(physicalId, accountId);

      if (removedKeys.length > 0) {
        context?.markUnsettled?.('Tags');
        await this.getS3ControlClient().send(
          new UntagResourceCommand({
            AccountId: accountId,
            ResourceArn: resourceArn,
            TagKeys: removedKeys,
          })
        );
      }
      if (tagsToApply.length > 0) {
        context?.markUnsettled?.('Tags');
        await this.getS3ControlClient().send(
          new TagResourceCommand({
            AccountId: accountId,
            ResourceArn: resourceArn,
            Tags: tagsToApply,
          })
        );
      }
      this.logger.debug(`Updated tags for S3 Express Directory Bucket ${physicalId}`);
    }
    await this.applyConfigurations(
      physicalId,
      configs,
      properties,
      previousProperties,
      false,
      (key) => context?.markUnsettled?.(key)
    );
    return {
      physicalId,
      wasReplaced: false,
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update S3 Express Directory Bucket ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
