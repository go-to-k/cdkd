import type { ElastiCacheProvider } from '../elasticache-provider.js';
import {
  CreateCacheSubnetGroupCommand,
  DeleteCacheSubnetGroupCommand,
  DescribeCacheSubnetGroupsCommand,
  ModifyCacheSubnetGroupCommand,
  ListTagsForResourceCommand,
  AddTagsToResourceCommand,
  RemoveTagsFromResourceCommand,
  type CacheSubnetGroup,
  type ModifyCacheSubnetGroupCommandInput,
} from '@aws-sdk/client-elasticache';
import type { MaskerFn } from '../../masked-retry-logger.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { clearOnUpdateRemoval } from '../../update-removal.js';
import { generatedNameFor } from '../../resource-name.js';
import { storedName } from '../../stored-name.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import {
  compareTagLists,
  readTagList,
  tagPlanWarning,
  refuseMalformedDesiredTags,
} from '../../tag-list.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
} from '../../../types/resource.js';

export function subnetGroupCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { tags: ReturnType<typeof refuseMalformedDesiredTags> } {
  return { tags: refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId) };
}

export async function createSubnetGroup(
  this: ElastiCacheProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  mask?: MaskerFn
): Promise<ResourceCreateResult> {
  this.logger.debug(`Creating CacheSubnetGroup ${logicalId}`);
  const { tags } = subnetGroupCreatePreflight(logicalId, resourceType, properties);

  const cacheSubnetGroupName = storedName(
    'AWS::ElastiCache::SubnetGroup',
    (properties['CacheSubnetGroupName'] as string | undefined) ||
      generatedNameFor('AWS::ElastiCache::SubnetGroup', logicalId)
  );

  try {
    await this.getCreateClient().send(
      new CreateCacheSubnetGroupCommand({
        CacheSubnetGroupName: cacheSubnetGroupName,
        CacheSubnetGroupDescription:
          (properties['Description'] as string | undefined) ??
          (properties['CacheSubnetGroupDescription'] as string | undefined) ??
          `Subnet group for ${logicalId}`,
        SubnetIds: properties['SubnetIds'] as string[],
        ...(tags.length > 0 && { Tags: tags }),
      })
    );

    this.logger.debug(
      `Successfully created CacheSubnetGroup ${logicalId}: ${cacheSubnetGroupName}`
    );

    return {
      physicalId: cacheSubnetGroupName,
      attributes: {
        CacheSubnetGroupName: cacheSubnetGroupName,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create CacheSubnetGroup ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          cacheSubnetGroupName,
          cause
        )
    );
  }
}

/** ElastiCache refuses a modify that changes nothing, as in an update of `Tags` alone. */
async function modifyUnlessUnchanged(
  this: ElastiCacheProvider,
  input: ModifyCacheSubnetGroupCommandInput
): Promise<CacheSubnetGroup | undefined> {
  try {
    return (await this.getClient().send(new ModifyCacheSubnetGroupCommand(input))).CacheSubnetGroup;
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.name !== 'InvalidParameterValueException' ||
      !/^No modifications were requested\b/i.test(error.message)
    )
      throw error;
  }
  const described = await this.getClient().send(
    new DescribeCacheSubnetGroupsCommand({ CacheSubnetGroupName: input.CacheSubnetGroupName })
  );
  return described.CacheSubnetGroups?.[0];
}

export async function updateSubnetGroup(
  this: ElastiCacheProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  mask?: MaskerFn
): Promise<ResourceUpdateResult> {
  this.logger.debug(`Updating CacheSubnetGroup ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

  try {
    // ModifyCacheSubnetGroup merges, so send a removed description explicitly, with the same
    // default as createSubnetGroup.
    const modified = await modifyUnlessUnchanged.call(this, {
      CacheSubnetGroupName: physicalId,
      CacheSubnetGroupDescription: clearOnUpdateRemoval(
        (properties['Description'] as string | undefined) ??
          (properties['CacheSubnetGroupDescription'] as string | undefined),
        (previousProperties['Description'] as string | undefined) ??
          (previousProperties['CacheSubnetGroupDescription'] as string | undefined),
        `Subnet group for ${logicalId}`
      ),
      SubnetIds: properties['SubnetIds'] as string[],
    });

    if (properties['Tags'] != null || previousProperties['Tags'] != null) {
      const subnetGroupArn = modified?.ARN;
      if (!subnetGroupArn) {
        throw new ProvisioningError(
          safeMsg`Could not resolve the ARN of CacheSubnetGroup ${logicalId}; its Tags were not updated`,
          resourceType,
          logicalId,
          physicalId
        );
      }
      const live = await this.getClient().send(
        new ListTagsForResourceCommand({ ResourceName: subnetGroupArn })
      );
      await this.applySubnetGroupTagDiff(
        subnetGroupArn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags'],
        normalizeAwsTagsToCfn(live.TagList)
      );
    }

    this.logger.debug(`Successfully updated CacheSubnetGroup ${logicalId}`);

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        CacheSubnetGroupName: physicalId,
      },
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update CacheSubnetGroup ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function deleteSubnetGroup(
  this: ElastiCacheProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting CacheSubnetGroup ${logicalId}: ${physicalId}`);

  try {
    await this.getClient().send(
      new DeleteCacheSubnetGroupCommand({
        CacheSubnetGroupName: physicalId,
      })
    );
    this.logger.debug(`Successfully deleted CacheSubnetGroup ${logicalId}`);
  } catch (error) {
    if (this.isNotFoundError(error, 'CacheSubnetGroupNotFoundFault')) {
      const clientRegion = await this.getClient().config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`CacheSubnetGroup ${physicalId} does not exist, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapDeleteError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to delete CacheSubnetGroup ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

/**
 * Removals come from the record (never untag others' tags), narrowed to live keys; adds are
 * desired tags whose live value differs.
 */
export async function applySubnetGroupTagDiff(
  this: ElastiCacheProvider,
  arn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  liveTags: Array<{ Key: string; Value: string }>
): Promise<void> {
  const plan = compareTagLists(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const live = new Map(liveTags.map((t) => [t.Key, t.Value]));
  const desired = readTagList(newTagsRaw, 'desired');
  const tagsToAdd =
    desired.kind === 'tags' ? desired.tags.filter((t) => live.get(t.Key) !== t.Value) : [];
  const tagsToRemove = plan.remove.filter((k) => live.has(k));
  if (tagsToRemove.length > 0) {
    await this.getClient().send(
      new RemoveTagsFromResourceCommand({ ResourceName: arn, TagKeys: tagsToRemove })
    );
  }
  if (tagsToAdd.length > 0) {
    await this.getClient().send(
      new AddTagsToResourceCommand({ ResourceName: arn, Tags: tagsToAdd })
    );
  }
}
