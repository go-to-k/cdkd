import { AppSyncClient } from '@aws-sdk/client-appsync';
import { S3Client } from '@aws-sdk/client-s3';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { getAccountInfo } from '../../../deployment/intrinsic-function-resolver.js';
import { canonicalizeRegion, derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';
import type { ResourceUpdateResult } from '../../../types/resource.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import { s3ClientDefaults } from '../../../utils/s3-client-defaults.js';
import type { AppSyncProvider } from '../appsync-provider.js';
import { displayAppSyncPhysicalId } from './shared.js';

export function getClient(this: AppSyncProvider): AppSyncClient {
  if (!this.client) {
    this.client = new AppSyncClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.client;
}

/** These creates take no idempotency token, so the SDK must not retry them on a 5xx. */
export function getCreateClient(this: AppSyncProvider): AppSyncClient {
  if (!this.createClient) {
    this.createClient = withoutServerErrorRetries(
      new AppSyncClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      })
    );
  }
  return this.createClient;
}

/** Ref and Fn::GetAtt return these ARNs from recorded attributes only. */
export async function buildAppSyncArn(
  this: AppSyncProvider,
  suffix: string,
  regionOverride?: string
): Promise<string> {
  const region = regionOverride ?? this.providerRegion ?? (await this.getClient().config.region());
  const accountInfo = await getAccountInfo(region);
  const { partition } = derivePartitionAndUrlSuffix(accountInfo.region);
  // The region may arrive upper-cased, and IAM matches ARNs case-sensitively.
  return `arn:${partition}:appsync:${canonicalizeRegion(accountInfo.region)}:${accountInfo.accountId}:${suffix}`;
}

/** Never throws: a throw after create would orphan the resource. */
export async function buildAppSyncArnOrWarn(
  this: AppSyncProvider,
  suffix: string,
  logicalId: string,
  physicalId: string
): Promise<string | undefined> {
  try {
    return await this.buildAppSyncArn(suffix);
  } catch (error) {
    this.logger.warn(
      `Created ${logicalId} (${physicalId}) but could not build its ARN attribute: ` +
        `${describeAwsFailure(error).detail}. ` +
        `Ref will resolve to the compound physical id until the next update.`
    );
    return undefined;
  }
}

/**
 * update() attributes replace the record's wholesale, so return every key. Only import may pass
 * omitArnOnFailure.
 */
export async function childRefAttributes(
  this: AppSyncProvider,
  resourceType: string,
  physicalId: string,
  regionOverride?: string,
  omitArnOnFailure = false
): Promise<Record<string, unknown> | undefined> {
  const parts = physicalId.split('|');
  const shownId = displayAppSyncPhysicalId(resourceType, physicalId);
  const arn = async (suffix: string): Promise<string | undefined> => {
    try {
      return await this.buildAppSyncArn(suffix, regionOverride);
    } catch (error) {
      if (!omitArnOnFailure) throw error;
      this.logger.warn(
        `Imported ${resourceType} (${shownId}) but its ARN attribute was NOT ` +
          `recorded: ${describeAwsFailure(error).detail}. ` +
          `Ref will resolve to the compound physical id, and Fn::GetAtt on the ARN ` +
          `will fail, until the resource's next update — or a later deploy that needs the ` +
          `attribute and re-reads it from AWS — heals the record.`
      );
      return undefined;
    }
  };
  if (resourceType === 'AWS::AppSync::DataSource' && parts.length === 2) {
    const [apiId, name] = parts as [string, string];
    const dataSourceArn = await arn(`apis/${apiId}/datasources/${name}`);
    return { ...(dataSourceArn && { DataSourceArn: dataSourceArn }), Name: name };
  }
  if (resourceType === 'AWS::AppSync::Resolver' && parts.length === 3) {
    const [apiId, typeName, fieldName] = parts as [string, string, string];
    const resolverArn = await arn(`apis/${apiId}/types/${typeName}/resolvers/${fieldName}`);
    return { ...(resolverArn && { ResolverArn: resolverArn }) };
  }
  if (resourceType === 'AWS::AppSync::ApiKey' && parts.length === 2) {
    const [apiId, apiKeyId] = parts as [string, string];
    const apiKeyArn = await arn(`apis/${apiId}/apikeys/${apiKeyId}`);
    return { ApiKey: apiKeyId, ...(apiKeyArn && { Arn: apiKeyArn }) };
  }
  return undefined;
}

export async function childUpdateResult(
  this: AppSyncProvider,
  resourceType: string,
  physicalId: string,
  mask: MaskerFn = maskerOrIdentity(undefined)
): Promise<ResourceUpdateResult> {
  let attributes: Record<string, unknown> | undefined;
  try {
    attributes = await this.childRefAttributes(resourceType, physicalId);
  } catch (error) {
    this.logger.warn(
      mask(
        `Updated ${resourceType} (${displayAppSyncPhysicalId(resourceType, physicalId)}) but could not rebuild its ARN attribute: ` +
          `${describeAwsFailure(error).detail}. ` +
          `The previously recorded attributes are kept.`
      )
    );
  }
  return { physicalId, wasReplaced: false, ...(attributes && { attributes }) };
}

export async function childImportAttributes(
  this: AppSyncProvider,
  resourceType: string,
  physicalId: string,
  region: string
): Promise<Record<string, unknown>> {
  try {
    return (await this.childRefAttributes(resourceType, physicalId, region, true)) ?? {};
  } catch (error) {
    this.logger.warn(
      `Imported ${resourceType} (${displayAppSyncPhysicalId(resourceType, physicalId)}) ` +
        `but could not build its ARN attribute: ` +
        `${describeAwsFailure(error).detail}. ` +
        `Ref will resolve to the compound physical id, and Fn::GetAtt on the ARN will ` +
        `fail, until the resource's next update — or a later deploy that needs the ` +
        `attribute and re-reads it from AWS — heals the record.`
    );
    return {};
  }
}

export function getS3Client(this: AppSyncProvider): S3Client {
  if (!this.s3Client) {
    this.s3Client = new S3Client({
      ...ambientClientDefaults(),
      ...s3ClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.s3Client;
}
