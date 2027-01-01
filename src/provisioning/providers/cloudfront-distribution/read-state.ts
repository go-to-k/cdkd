import type { CloudFrontDistributionProvider } from '../cloudfront-distribution-provider.js';
import {
  GetDistributionCommand,
  GetDistributionConfigCommand,
  ListTagsForResourceCommand,
  NoSuchDistribution,
  NoSuchResource,
  type DistributionConfig,
} from '@aws-sdk/client-cloudfront';
import { DISTRIBUTION_LIST_ORDER, isStagingConfig, loggingWithoutBucket } from './shared.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { hasOwnKey } from '../../../utils/own-keys.js';
import {
  type MirroredMember,
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  RESOURCE_NOT_FOUND,
} from '../../../types/resource.js';

export async function readCurrentState(
  this: CloudFrontDistributionProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::CloudFront::Distribution') return undefined;

  let config: DistributionConfig | undefined;
  try {
    const response = await this.cloudFrontClient.send(
      new GetDistributionConfigCommand({ Id: physicalId })
    );
    config = response.DistributionConfig;
  } catch (error) {
    if (error instanceof NoSuchDistribution) return RESOURCE_NOT_FOUND;
    throw error;
  }
  if (!config) return undefined;

  const result: Record<string, unknown> = {
    DistributionConfig: this.convertToCfnFormat(config as unknown as Record<string, unknown>),
  };

  try {
    const getResponse = await this.cloudFrontClient.send(
      new GetDistributionCommand({ Id: physicalId })
    );
    const arn = getResponse.Distribution?.ARN;
    if (arn) {
      const tagsResponse = await this.cloudFrontClient.send(
        new ListTagsForResourceCommand({ Resource: arn })
      );
      const items = tagsResponse.Tags?.Items ?? [];
      const cfnTags = items
        .filter((t) => typeof t.Key === 'string' && !t.Key.startsWith('aws:cdk:'))
        .map((t) => ({ Key: t.Key as string, Value: t.Value ?? '' }));
      if (cfnTags.length > 0) {
        result['Tags'] = cfnTags;
      }
    }
  } catch (error) {
    if (!(error instanceof NoSuchDistribution) && !(error instanceof NoSuchResource)) throw error;
    this.logger.debug(
      `Tag read for CloudFront Distribution ${physicalId} failed during drift read: ${describeAwsFailure(error).detail}`
    );
  }

  return result;
}

export function canonicalizeDriftProperties(
  this: CloudFrontDistributionProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  return withoutStagingPolicyId(resourceType, canonicalConfig(resourceType, properties));
}

function withoutStagingPolicyId(
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::CloudFront::Distribution') return properties;
  const config = properties['DistributionConfig'];
  if (
    typeof config !== 'object' ||
    config === null ||
    Array.isArray(config) ||
    !hasOwnKey(config, 'ContinuousDeploymentPolicyId') ||
    !isStagingConfig(config as Record<string, unknown>)
  ) {
    return properties;
  }
  const { ContinuousDeploymentPolicyId: _owned, ...rest } = config as Record<string, unknown>;
  return { ...properties, DistributionConfig: rest };
}

/**
 * Dropping CallerReference hides nothing unsettled: mergeUpdateConfig never sends the bag's value,
 * only the immutable one read from AWS.
 */
export function canonicalizeUnsettledProperties(
  this: CloudFrontDistributionProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  return canonicalConfig(resourceType, properties);
}

function canonicalConfig(
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::CloudFront::Distribution') return properties;
  const config = properties['DistributionConfig'];
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return properties;
  const logging = loggingWithoutBucket((config as Record<string, unknown>)['Logging']);
  if (!logging && !hasOwnKey(config, 'CallerReference')) return properties;
  const { CallerReference: _dropped, ...rest } = config as Record<string, unknown>;
  if (logging) rest['Logging'] = logging;
  return { ...properties, DistributionConfig: rest };
}

/** Claim unordered lists leaf-only so it never reaches ordered lists nested in their elements. */
export function getDriftUnorderedPaths(
  this: CloudFrontDistributionProvider,
  resourceType: string
): string[] {
  if (resourceType !== 'AWS::CloudFront::Distribution') return [];
  return Object.entries(DISTRIBUTION_LIST_ORDER)
    .filter(([, row]) => row.order === 'unordered')
    .map(([path]) => `${path.replaceAll('[]', '')}[]`);
}

export async function getAttribute(
  this: CloudFrontDistributionProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string
): Promise<unknown> {
  if (attributeName === 'Id' || attributeName === 'DistributionId') {
    return physicalId;
  }

  if (attributeName === 'DomainName') {
    const response = await this.cloudFrontClient.send(
      new GetDistributionCommand({ Id: physicalId })
    );
    return response.Distribution?.DomainName;
  }

  throw new Error(`Unsupported attribute: ${attributeName} for AWS::CloudFront::Distribution`);
}

export async function importImpl(
  this: CloudFrontDistributionProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.knownPhysicalId) {
    try {
      await this.cloudFrontClient.send(new GetDistributionCommand({ Id: input.knownPhysicalId }));
      return { physicalId: input.knownPhysicalId, attributes: {} };
    } catch (err) {
      if (err instanceof NoSuchDistribution) return null;
      throw err;
    }
  }

  return null;
}

export function getMirroredMembers(
  this: CloudFrontDistributionProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Promise<MirroredMember[]> {
  if (resourceType !== 'AWS::CloudFront::Distribution') return Promise.resolve([]);
  const config = properties['DistributionConfig'] as Record<string, unknown> | undefined;
  const mirrors: MirroredMember[] = [];
  if (loggingWithoutBucket(config?.['Logging'])) {
    mirrors.push({
      path: ['DistributionConfig', 'Logging', 'Prefix'],
      holdsDeclared: (live) => live === '',
    });
  }
  const restrictions = config?.['Restrictions'] as Record<string, unknown> | undefined;
  const geo = restrictions?.['GeoRestriction'] as Record<string, unknown> | undefined;
  if (
    typeof geo === 'object' &&
    geo !== null &&
    geo['RestrictionType'] !== undefined &&
    !['Locations', 'Items', 'Quantity'].some((key) => geo[key] !== undefined)
  ) {
    mirrors.push({
      path: ['DistributionConfig', 'Restrictions', 'GeoRestriction', 'RestrictionType'],
      holdsDeclared: (live) => live === 'none',
    });
  }
  return Promise.resolve(mirrors);
}
