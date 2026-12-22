import type { ElastiCacheProvider } from '../elasticache-provider.js';
import { markNotGone } from '../../not-gone.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import { maskerOrIdentity, type MaskerFn } from '../../masked-retry-logger.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { DeleteContext } from '../../region-check.js';
import type {
  ResourceCreateResult,
  ResourceUpdateResult,
  CreateContext,
  UpdateContext,
} from '../../../types/resource.js';
import { subnetGroupCreatePreflight } from './subnet-group.js';
import { cacheClusterCreatePreflight } from './cache-cluster.js';

/**
 * AWS error text stays out of the thrown message, which is persisted. `build` runs twice: keep it
 * side-effect-free and thread `error` as `cause`.
 */
export function wrapCaughtError(
  this: ElastiCacheProvider,
  mask: MaskerFn | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const m = maskerOrIdentity(mask);
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(m, error, build);
  this.logger.debug(m(build(m(failure.detail)).message));
  const wrapped = build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

/**
 * Delete classifiers read `NotFound` in a message as "already deleted", so another object's
 * not-found class is marked `markNotGone`.
 */
export function wrapDeleteError(
  this: ElastiCacheProvider,
  mask: ((text: string) => string) | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  const thrown = this.wrapCaughtError(mask, error, build);
  return error instanceof Error && error.name.includes('NotFound') ? markNotGone(thrown) : thrown;
}

export function refuseCreate(
  this: ElastiCacheProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  if (resourceType === 'AWS::ElastiCache::SubnetGroup') {
    subnetGroupCreatePreflight(logicalId, resourceType, properties, context);
  } else if (resourceType === 'AWS::ElastiCache::CacheCluster') {
    cacheClusterCreatePreflight(logicalId, resourceType, properties, context);
  }
}

export async function create(
  this: ElastiCacheProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const mask = context?.maskSecrets;
  switch (resourceType) {
    case 'AWS::ElastiCache::SubnetGroup':
      return this.createSubnetGroup(logicalId, resourceType, properties, mask);
    case 'AWS::ElastiCache::CacheCluster':
      return this.createCacheCluster(logicalId, resourceType, properties, mask);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export async function update(
  this: ElastiCacheProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  const mask = context?.maskSecrets;
  switch (resourceType) {
    case 'AWS::ElastiCache::SubnetGroup':
      return this.updateSubnetGroup(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        mask
      );
    case 'AWS::ElastiCache::CacheCluster':
      return this.updateCacheCluster(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        mask,
        context
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function deleteImpl(
  this: ElastiCacheProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  switch (resourceType) {
    case 'AWS::ElastiCache::SubnetGroup':
      return this.deleteSubnetGroup(logicalId, physicalId, resourceType, context);
    case 'AWS::ElastiCache::CacheCluster':
      return this.deleteCacheCluster(logicalId, physicalId, resourceType, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export function isNotFoundError(
  this: ElastiCacheProvider,
  error: unknown,
  faultName: string
): boolean {
  if (!(error instanceof Error)) return false;
  const name = (error as { name?: string }).name ?? '';
  const message = error.message.toLowerCase();
  return name === faultName || message.includes('not found') || message.includes('does not exist');
}
