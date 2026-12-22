import type { S3TablesProvider } from '../s3-tables-provider.js';
import {
  ListTagsForResourceCommand,
  NotFoundException,
  TagResourceCommand,
  UntagResourceCommand,
} from '@aws-sdk/client-s3tables';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { compositeIdFormatMessage } from '../../composite-id.js';
import { planTagDiff, tagPlanWarning, type CfnTagEntry } from '../../tag-list.js';
import { pasteableCommand } from '../../../utils/pasteable-command.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { S3_TABLES_TABLE_ID_FORMAT, sentence } from './shared.js';

/**
 * S3Tables rejects an empty `tags: {}` map (InvalidRequestException), so an empty list returns
 * undefined.
 */
export function tagListToSdkMap(
  this: S3TablesProvider,
  tags: CfnTagEntry[]
): Record<string, string> | undefined {
  if (tags.length === 0) return undefined;
  const map: Record<string, string> = {};
  for (const t of tags) map[t.Key] = t.Value;
  return map;
}

/**
 * A fresh table can briefly 404 (NotFoundException → []); other failures must throw, or drift
 * reads them as all tags removed.
 */
export async function readTagsBestEffort(
  this: S3TablesProvider,
  resourceArn: string
): Promise<Array<{ Key: string; Value: string }>> {
  try {
    const resp = await this.getClient().send(new ListTagsForResourceCommand({ resourceArn }));
    const tags = resp.tags ?? {};
    const out: Array<{ Key: string; Value: string }> = [];
    for (const [Key, Value] of Object.entries(tags)) {
      out.push({ Key, Value });
    }
    return out;
  } catch (err) {
    if (!(err instanceof NotFoundException)) throw err;
    this.logger.debug(
      `readTagsBestEffort: ListTagsForResource failed for ${resourceArn}: ${describeAwsFailure(err).detail} — emitting Tags: []`
    );
    return [];
  }
}

/**
 * Tag failures must throw so state is not written and the next deploy retries; untag runs before
 * tag.
 */
export async function applyTableTagsDiff(
  this: S3TablesProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  previousTags: unknown,
  newTags: unknown,
  mask: ((text: string) => string) | undefined
): Promise<void> {
  const plan = planTagDiff(previousTags, newTags);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const removedKeys = plan.remove;
  const upserts: Record<string, string> = Object.fromEntries(plan.set);

  if (removedKeys.length === 0 && Object.keys(upserts).length === 0) return;

  const resolvedParts = await this.resolveTableParts(physicalId);
  if (resolvedParts === 'not-found') {
    throw new ProvisioningError(
      `applyTableTagsDiff: table '${physicalId}' no longer exists (state is out of sync) — ` +
        `refusing to silently drop the tag update`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  if (resolvedParts === 'unparseable') {
    throw new ProvisioningError(
      `applyTableTagsDiff: ` +
        `${compositeIdFormatMessage(S3_TABLES_TABLE_ID_FORMAT, logicalId, physicalId)}. ` +
        `Cannot derive the table ARN for the tag update, and refusing to silently drop it.`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  const { tableBucketARN, namespace, name } = resolvedParts;

  const resourceArn = await this.lookupTableArn(tableBucketARN, namespace, name);
  if (!resourceArn) {
    throw new ProvisioningError(
      // `cdkd state orphan` drops whole stacks; keep `cdkd orphan <construct-path>`, with no
      // interpolation inside the prose quotes (shell injection).
      safeMsg`applyTableTagsDiff: GetTable returned no tableARN for ${physicalId} — table is gone ` +
        `or state is out-of-sync. Refusing to silently drop the tag update. If the table was ` +
        `deleted out-of-band, drop just this resource's record with the command below, ` +
        `filling in the construct path the CDK app gave this resource — its aws:cdk:path ` +
        `Metadata entry in the synthesized template.` +
        `\nClean up with: ${pasteableCommand('cdkd orphan', [{ hole: 'constructPath' }]).command}`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  if (removedKeys.length > 0) {
    try {
      await this.getClient().send(new UntagResourceCommand({ resourceArn, tagKeys: removedKeys }));
    } catch (err) {
      const cause = err instanceof Error ? err : undefined;
      throw this.wrapCaughtError(
        mask,
        err,
        (text) =>
          new ProvisioningError(
            `applyTableTagsDiff: UntagResource failed for ${resourceArn} (keys: ${removedKeys.join(', ')}): ${sentence(text)} State has NOT been updated so the next deploy will retry the tag-diff.`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  if (Object.keys(upserts).length > 0) {
    try {
      await this.getClient().send(new TagResourceCommand({ resourceArn, tags: upserts }));
    } catch (err) {
      const cause = err instanceof Error ? err : undefined;
      throw this.wrapCaughtError(
        mask,
        err,
        (text) =>
          new ProvisioningError(
            `applyTableTagsDiff: TagResource failed for ${resourceArn} (keys: ${Object.keys(upserts).join(', ')}): ${sentence(text)} State has NOT been updated so the next deploy will retry the tag-diff.`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }
}

export async function applyTableBucketTagsDiff(
  this: S3TablesProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  previousTags: unknown,
  newTags: unknown,
  mask: ((text: string) => string) | undefined
): Promise<void> {
  const plan = planTagDiff(previousTags, newTags);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const removedKeys = plan.remove;
  const upserts: Record<string, string> = Object.fromEntries(plan.set);

  if (removedKeys.length === 0 && Object.keys(upserts).length === 0) return;

  const resourceArn = physicalId;

  if (removedKeys.length > 0) {
    try {
      await this.getClient().send(new UntagResourceCommand({ resourceArn, tagKeys: removedKeys }));
    } catch (err) {
      const cause = err instanceof Error ? err : undefined;
      throw this.wrapCaughtError(
        mask,
        err,
        (text) =>
          new ProvisioningError(
            `applyTableBucketTagsDiff: UntagResource failed for ${resourceArn} (keys: ${removedKeys.join(', ')}): ${sentence(text)} State has NOT been updated so the next deploy will retry the tag-diff.`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  if (Object.keys(upserts).length > 0) {
    try {
      await this.getClient().send(new TagResourceCommand({ resourceArn, tags: upserts }));
    } catch (err) {
      const cause = err instanceof Error ? err : undefined;
      throw this.wrapCaughtError(
        mask,
        err,
        (text) =>
          new ProvisioningError(
            `applyTableBucketTagsDiff: TagResource failed for ${resourceArn} (keys: ${Object.keys(upserts).join(', ')}): ${sentence(text)} State has NOT been updated so the next deploy will retry the tag-diff.`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }
}
