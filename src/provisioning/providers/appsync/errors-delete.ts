import {
  GetGraphqlApiCommand,
  TagResourceCommand,
  UntagResourceCommand,
} from '@aws-sdk/client-appsync';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { DeleteContext } from '../../region-check.js';
import { planTagDiff, tagPlanWarning } from '../../tag-list.js';
import type { ResourceDeleteResult } from '../../../types/resource.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { isAuxiliaryFailure } from '../../auxiliary-failure.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import type { AppSyncProvider } from '../appsync-provider.js';
import { displayAppSyncPhysicalId } from './shared.js';

export async function applyTagDiff(
  this: AppSyncProvider,
  apiId: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown,
  mask: MaskerFn = maskerOrIdentity(undefined)
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  if (plan.set.size === 0 && plan.remove.length === 0) return;

  let arn = this.arnCache.get(apiId);
  if (!arn) {
    try {
      const resp = await this.getClient().send(new GetGraphqlApiCommand({ apiId }));
      arn = resp.graphqlApi?.arn;
    } catch (error) {
      throw this.wrapUpdateError(error, resourceType, logicalId, apiId, 'GraphqlApi', mask);
    }
    if (!arn) {
      throw new ProvisioningError(
        `Could not resolve ARN for AppSync GraphqlApi ${apiId} to apply tags diff`,
        resourceType,
        logicalId,
        apiId
      );
    }
    this.arnCache.set(apiId, arn);
  }

  const tagKeysToRemove = plan.remove;
  const tagsToAdd = Object.fromEntries(plan.set);

  if (tagKeysToRemove.length > 0) {
    try {
      await this.getClient().send(
        new UntagResourceCommand({
          resourceArn: arn,
          tagKeys: tagKeysToRemove,
        })
      );
    } catch (error) {
      throw this.wrapUpdateError(error, resourceType, logicalId, apiId, 'GraphqlApi (untag)', mask);
    }
  }
  if (Object.keys(tagsToAdd).length > 0) {
    try {
      await this.getClient().send(
        new TagResourceCommand({
          resourceArn: arn,
          tags: tagsToAdd,
        })
      );
    } catch (error) {
      throw this.wrapUpdateError(error, resourceType, logicalId, apiId, 'GraphqlApi (tag)', mask);
    }
  }
}

export function wrapUpdateError(
  this: AppSyncProvider,
  error: unknown,
  resourceType: string,
  logicalId: string,
  physicalId: string,
  subType: string,
  mask: MaskerFn = maskerOrIdentity(undefined),
  auxiliary = false
): ProvisioningError {
  const cause = error instanceof Error ? error : undefined;
  const build = (text: string): ProvisioningError =>
    new ProvisioningError(
      `Failed to update AppSync ${subType} ${logicalId}: ${text}`,
      resourceType,
      logicalId,
      physicalId,
      cause
    );
  const failure = describeAwsFailure(error);
  if (error instanceof Error && failure.redacted) {
    return this.withheldAwsFailure(mask, failure.detail, failure.summary, build, auxiliary);
  }
  return wrapMaskedAwsError(mask, error, build);
}

/** `build` must pass `error` as `cause` and be side-effect free: it runs twice. */
export function wrapCaughtError(
  this: AppSyncProvider,
  mask: MaskerFn,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!(error instanceof Error) || !failure.redacted) return wrapMaskedAwsError(mask, error, build);
  return this.withheldAwsFailure(
    mask,
    failure.detail,
    failure.summary,
    build,
    isAuxiliaryFailure(error)
  );
}

/**
 * Thrown messages are persisted and AWS text can name account and role ARNs, so it goes only to
 * debug, masked.
 */
export function withheldAwsFailure(
  this: AppSyncProvider,
  mask: MaskerFn,
  detail: string,
  summary: string,
  build: (text: string) => ProvisioningError,
  auxiliary = false
): ProvisioningError {
  this.logger.debug(mask(build(mask(detail)).message));
  const relay = auxiliary ? '' : relayedNameCollision(detail);
  return markRedactedCause(build(`${mask(summary)}${relay}`));
}

export async function deleteImpl(
  this: AppSyncProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  switch (resourceType) {
    case 'AWS::AppSync::GraphQLApi':
      return this.deleteGraphQLApi(logicalId, physicalId, resourceType, context);
    case 'AWS::AppSync::GraphQLSchema':
      this.logger.debug(`Schema ${logicalId} is deleted with its API, skipping`);
      return;
    case 'AWS::AppSync::DataSource':
      return this.deleteDataSource(logicalId, physicalId, resourceType, context);
    case 'AWS::AppSync::Resolver':
      return this.deleteResolver(logicalId, physicalId, resourceType, context);
    case 'AWS::AppSync::ApiKey':
      return this.deleteApiKey(logicalId, physicalId, resourceType, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export function getAttribute(
  this: AppSyncProvider,
  physicalId: string,
  resourceType: string,
  attributeName: string
): Promise<unknown> {
  this.logger.debug(
    `getAttribute for ${resourceType} ${displayAppSyncPhysicalId(resourceType, physicalId)}: ${attributeName}`
  );
  return Promise.resolve(undefined);
}

export function getDriftUnknownPaths(this: AppSyncProvider, resourceType: string): string[] {
  if (resourceType === 'AWS::AppSync::GraphQLSchema') {
    return ['DefinitionS3Location'];
  }
  if (resourceType === 'AWS::AppSync::Resolver') {
    return [
      'CodeS3Location',
      'RequestMappingTemplateS3Location',
      'ResponseMappingTemplateS3Location',
    ];
  }
  return [];
}
