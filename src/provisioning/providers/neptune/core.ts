import type { NeptuneProvider } from '../neptune-provider.js';
import {
  NeptuneClient,
  AddTagsToResourceCommand,
  RemoveTagsFromResourceCommand,
} from '@aws-sdk/client-neptune';
import { EC2Client } from '@aws-sdk/client-ec2';
import { markIfMisreadAsGone } from '../../already-deleted-message.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import type { DeleteContext } from '../../region-check.js';
import { planTagDiff, tagPlanWarning } from '../../tag-list.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceIdentityVerdict,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { subnetGroupCreatePreflight } from './subnet-group.js';
import { clusterCreatePreflight } from './cluster-create.js';
import { instanceCreatePreflight } from './instance.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from '../ambiguous-create.js';
import { maskerOrIdentity } from '../../masked-retry-logger.js';
import { isDbIdentifier } from './shared.js';

export function getClient(this: NeptuneProvider): NeptuneClient {
  if (!this.neptuneClient) {
    // Build both clients in one call so they capture the same active identity.
    this.neptuneClient = new NeptuneClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
    this.createClient = withoutServerErrorRetries(
      new NeptuneClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      })
    );
  }
  return this.neptuneClient;
}

export function getEc2Client(this: NeptuneProvider): EC2Client {
  if (!this.ec2Client) {
    this.ec2Client = new EC2Client({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.ec2Client;
}

/**
 * No SDK retry on 5xx for creates: with no idempotency token, replaying a successful create
 * surfaces as a false name collision.
 */
export function getCreateClient(this: NeptuneProvider): NeptuneClient {
  this.getClient();
  return this.createClient as NeptuneClient;
}

export function refuseCreate(
  this: NeptuneProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  if (resourceType === 'AWS::Neptune::DBSubnetGroup') {
    subnetGroupCreatePreflight(logicalId, resourceType, properties, context);
  } else if (resourceType === 'AWS::Neptune::DBCluster') {
    clusterCreatePreflight.call(this, logicalId, resourceType, properties, context);
  } else if (resourceType === 'AWS::Neptune::DBInstance') {
    instanceCreatePreflight.call(this, logicalId, resourceType, properties, context);
  }
}

export async function create(
  this: NeptuneProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  const mask = context?.maskSecrets;
  switch (resourceType) {
    case 'AWS::Neptune::DBSubnetGroup':
      return this.createDBSubnetGroup(logicalId, resourceType, properties, mask);
    case 'AWS::Neptune::DBCluster':
      return this.createDBCluster(
        logicalId,
        resourceType,
        properties,
        mask,
        context?.replayingState === true
      );
    case 'AWS::Neptune::DBInstance':
      return this.createDBInstance(
        logicalId,
        resourceType,
        properties,
        mask,
        context?.replayingState === true
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export async function update(
  this: NeptuneProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  switch (resourceType) {
    case 'AWS::Neptune::DBSubnetGroup':
      return this.updateDBSubnetGroup(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context?.maskSecrets
      );
    case 'AWS::Neptune::DBCluster':
      return this.updateDBCluster(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        context
      );
    case 'AWS::Neptune::DBInstance':
      return this.updateDBInstance(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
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
  this: NeptuneProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  _properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void> {
  switch (resourceType) {
    case 'AWS::Neptune::DBSubnetGroup':
      return this.deleteDBSubnetGroup(logicalId, physicalId, resourceType, context);
    case 'AWS::Neptune::DBCluster':
      return this.deleteDBCluster(logicalId, physicalId, resourceType, context);
    case 'AWS::Neptune::DBInstance':
      return this.deleteDBInstance(logicalId, physicalId, resourceType, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

/**
 * Thrown messages are persisted, so AWS text is withheld (it can name the caller's ARN). `build`
 * runs twice: keep it side-effect free.
 */
export function wrapCaughtError(
  this: NeptuneProvider,
  mask: ((text: string) => string) | undefined,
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

/** Callers handle the resource being gone first, so no "not found" left in the text is proof of it. */
export function wrapDeleteError(
  this: NeptuneProvider,
  mask: ((text: string) => string) | undefined,
  error: unknown,
  build: (text: string) => ProvisioningError
): ProvisioningError {
  return markIfMisreadAsGone(this.wrapCaughtError(mask, error, build), error);
}

export async function applyTagDiff(
  this: NeptuneProvider,
  arn: string,
  resourceType: string,
  logicalId: string,
  oldTagsRaw: unknown,
  newTagsRaw: unknown
): Promise<void> {
  const plan = planTagDiff(oldTagsRaw, newTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const tagsToAdd = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
  const tagsToRemove = plan.remove;

  if (tagsToRemove.length > 0) {
    await this.getClient().send(
      new RemoveTagsFromResourceCommand({ ResourceName: arn, TagKeys: tagsToRemove })
    );
    this.logger.debug(`Removed ${tagsToRemove.length} tag(s) from Neptune resource ${arn}`);
  }
  if (tagsToAdd.length > 0) {
    await this.getClient().send(
      new AddTagsToResourceCommand({ ResourceName: arn, Tags: tagsToAdd })
    );
    this.logger.debug(`Added/updated ${tagsToAdd.length} tag(s) on Neptune resource ${arn}`);
  }
}

export function isNotFoundError(this: NeptuneProvider, error: unknown, faultName: string): boolean {
  if (!(error instanceof Error)) return false;
  const name = (error as { name?: string }).name ?? '';
  const message = error.message.toLowerCase();
  return name === faultName || message.includes('not found') || message.includes('does not exist');
}

/** DB identifiers are case-insensitive and shared across Neptune, RDS and DocumentDB. */
export async function isSameResource(
  this: NeptuneProvider,
  journaledPhysicalId: string,
  record: { physicalId: string },
  resourceType: string,
  context: { expectedRegion: string }
): Promise<ResourceIdentityVerdict> {
  if (resourceType !== 'AWS::Neptune::DBCluster' && resourceType !== 'AWS::Neptune::DBInstance') {
    return 'unknown';
  }
  if (!isDbIdentifier(journaledPhysicalId) || !isDbIdentifier(record.physicalId)) {
    return 'unknown';
  }
  if (journaledPhysicalId.toLowerCase() === record.physicalId.toLowerCase()) return 'same';
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return 'unknown';
  const recordResourceId = await this.readDbResourceIdIfExists(resourceType, record.physicalId);
  if (recordResourceId === undefined) return 'unknown';
  const journaledResourceId = await this.readDbResourceIdIfExists(
    resourceType,
    journaledPhysicalId
  );
  if (journaledResourceId === undefined) return 'different';
  return journaledResourceId === recordResourceId ? 'same' : 'different';
}

export function recreatedCopyIdentity(
  this: NeptuneProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::Neptune::DBInstance') return Promise.resolve(undefined);
  return resourceIdentity.call(this, physicalId, resourceType, context);
}

export async function resourceIdentity(
  this: NeptuneProvider,
  physicalId: string,
  resourceType: string,
  context: { expectedRegion: string }
): Promise<string | ResourceNotFound | undefined> {
  if (resourceType !== 'AWS::Neptune::DBCluster' && resourceType !== 'AWS::Neptune::DBInstance') {
    return undefined;
  }
  if (!isDbIdentifier(physicalId)) return undefined;
  const clientRegion = await this.getClient().config.region();
  if (clientRegion !== context.expectedRegion) return undefined;
  const live = await this.readDbResourceIdIfExists(resourceType, physicalId);
  return live === undefined ? RESOURCE_NOT_FOUND : live;
}

/**
 * Only the not-found fault or an empty list means gone; the describe also answers for
 * RDS/DocumentDB, so another engine throws.
 */
export async function readDbResourceIdIfExists(
  this: NeptuneProvider,
  resourceType: 'AWS::Neptune::DBCluster' | 'AWS::Neptune::DBInstance',
  identifier: string
): Promise<string | undefined> {
  const isCluster = resourceType === 'AWS::Neptune::DBCluster';
  let found:
    | {
        identifier: string | undefined;
        engine: string | undefined;
        resourceId: string | undefined;
      }
    | undefined;
  try {
    if (isCluster) {
      const cluster = await this.describeDBCluster(identifier);
      found = cluster && {
        identifier: cluster.DBClusterIdentifier,
        engine: cluster.Engine,
        resourceId: cluster.DbClusterResourceId,
      };
    } else {
      const instance = await this.describeDBInstance(identifier);
      found = instance && {
        identifier: instance.DBInstanceIdentifier,
        engine: instance.Engine,
        resourceId: instance.DbiResourceId,
      };
    }
  } catch (error) {
    const notFound = isCluster ? 'DBClusterNotFoundFault' : 'DBInstanceNotFoundFault';
    if ((error as { name?: unknown } | null)?.name === notFound) return undefined;
    throw error;
  }
  if (found === undefined) return undefined;
  const api = isCluster ? 'DescribeDBClusters' : 'DescribeDBInstances';
  if (found.identifier?.toLowerCase() !== identifier.toLowerCase()) {
    throw new Error(`${api} answered for another identifier`);
  }
  if (found.engine !== 'neptune') {
    throw new Error(`${api} answered for a resource of another engine`);
  }
  if (typeof found.resourceId !== 'string' || found.resourceId === '') {
    throw new Error(`${api} returned no resource id`);
  }
  return found.resourceId;
}
