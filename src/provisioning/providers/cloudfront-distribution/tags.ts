import type { CloudFrontDistributionProvider } from '../cloudfront-distribution-provider.js';
import { TagResourceCommand, UntagResourceCommand, type Tag } from '@aws-sdk/client-cloudfront';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { SecretMasker } from '../../../types/resource.js';
import { planTagDiff, tagPlanWarning, type CfnTagEntry } from '../../tag-list.js';

export function toSdkTags(
  this: CloudFrontDistributionProvider,
  tags: CfnTagEntry[]
): Tag[] | undefined {
  const map = new Map(tags.map((t) => [t.Key, t.Value] as const));
  if (map.size === 0) return undefined;
  return [...map.entries()].map(([Key, Value]) => ({ Key, Value }));
}

export function computeTagDiff(
  this: CloudFrontDistributionProvider,
  previousTags: unknown,
  newTags: unknown,
  resourceType: string,
  logicalId: string
): { removed: string[]; upserts: Tag[] } {
  const plan = planTagDiff(previousTags, newTags);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const upserts: Tag[] = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
  return { removed: plan.remove, upserts };
}

/**
 * Untag before tagging so a stale Untag cannot clear an upsert. Errors must throw so state keeps
 * the old tags for retry.
 */
export async function applyTagDiff(
  this: CloudFrontDistributionProvider,
  arn: string | undefined,
  previousTags: unknown,
  newTags: unknown,
  physicalId: string,
  logicalId: string,
  resourceType: string,
  mask?: SecretMasker
): Promise<void> {
  const { removed, upserts } = this.computeTagDiff(previousTags, newTags, resourceType, logicalId);
  if (removed.length === 0 && upserts.length === 0) return;

  if (!arn) {
    throw new ProvisioningError(
      `CloudFront Distribution ${physicalId}: GetDistribution returned no ARN; ` +
        `cannot apply tag diff (removed=${removed.length}, upserts=${upserts.length}). ` +
        `Refusing to silently drop the tag update — retry on next deploy or check SDK version.`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  try {
    if (removed.length > 0) {
      this.logger.debug(`Untagging CloudFront Distribution ${arn}: ${removed.join(', ')}`);
      await this.cloudFrontClient.send(
        new UntagResourceCommand({
          Resource: arn,
          TagKeys: { Items: removed },
        })
      );
    }
    if (upserts.length > 0) {
      this.logger.debug(
        `Tagging CloudFront Distribution ${arn}: ${upserts.map((t) => t.Key).join(', ')}`
      );
      await this.cloudFrontClient.send(
        new TagResourceCommand({
          Resource: arn,
          Tags: { Items: upserts },
        })
      );
    }
  } catch (err) {
    const cause = err instanceof Error ? err : undefined;
    throw this.wrapCaughtError(
      mask,
      err,
      (text) =>
        new ProvisioningError(
          `CloudFront Distribution ${physicalId}: tag diff failed (removed=${removed.length}, ` +
            `upserts=${upserts.length}): ${text}${text.endsWith('.') ? '' : '.'} ` +
            `UpdateDistribution succeeded but TagResource/UntagResource did not — state has NOT been updated so the next deploy will retry the tag-diff.`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}
