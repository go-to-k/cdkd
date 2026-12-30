import { isUsableAttemptedName } from '../../state/unsettled-properties.js';
import { directoryBucketUnsettledValueSettled } from './s3-directory-bucket/unsettled-verdict.js';
import {
  S3Client,
  DeleteBucketMetricsConfigurationCommand,
  DeleteBucketInventoryConfigurationCommand,
  HeadBucketCommand,
} from '@aws-sdk/client-s3';
import { S3ControlClient } from '@aws-sdk/client-s3-control';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { EC2Client, DescribeAvailabilityZonesCommand } from '@aws-sdk/client-ec2';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import {
  ambientClientDefaults,
  clientDefaultsFor,
  type CredentialConfig,
} from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { s3ClientDefaults } from '../../utils/s3-client-defaults.js';
import {
  create,
  createPreflight,
  applyConfigurations,
  deleteItemIdempotently,
} from './s3-directory-bucket/create.js';
import { update } from './s3-directory-bucket/update.js';
import {
  deleteImpl,
  deleteBucketWithEmptyRetry,
  emptyBucket,
} from './s3-directory-bucket/delete.js';
import {
  readState,
  readEncryption,
  readLifecycle,
  readMetrics,
  readInventory,
  readTags,
  importImpl,
} from './s3-directory-bucket/read-state.js';
import {
  itemId,
  recordedItems,
  canonicalizeConfigurationsForDrift,
  liveMatchesDesired,
} from './s3-directory-bucket/configurations.js';
import type { DesiredConfigurations } from './s3-directory-bucket/configurations.js';

const DIRECTORY_BUCKET_KEYS: readonly string[] = [
  'BucketEncryption',
  'BucketName',
  'DataRedundancy',
  'InventoryConfigurations',
  'LifecycleConfiguration',
  'MetricsConfigurations',
  'Tags',
];

export class S3DirectoryBucketProvider implements ResourceProvider {
  s3Client: S3Client;
  createClient: Promise<S3Client> | undefined;
  readonly credentialConfig: CredentialConfig;
  stsClient: STSClient;
  logger: ConsoleLogger = getLogger().child('S3DirectoryBucketProvider');

  /**
   * AWS error text stays out of the persisted message (it can name role ARNs). `build` runs twice:
   * keep it side-effect free, with `error` as `cause`.
   */
  wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const wrapped = build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::S3Express::DirectoryBucket',
      new Set([
        'DataRedundancy',
        'LocationName',
        'BucketName',
        'Tags',
        'BucketEncryption',
        'LifecycleConfiguration',
        'MetricsConfigurations',
        'InventoryConfigurations',
      ]),
    ],
  ]);

  /**
   * The post-update proof compares without canonicalizing, so a config AWS holds as asked is
   * answered in the template's spelling.
   */
  async readUnsettled(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>,
    desiredProperties?: Record<string, unknown>,
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const live = await this.readState(physicalId);
    if (live === RESOURCE_NOT_FOUND) return live;
    const desired = desiredProperties ?? recordedProperties ?? {};
    const out: Record<string, unknown> = {};
    for (const name of names) {
      if (!Object.hasOwn(live, name)) continue;
      if (desired[name] !== undefined && liveMatchesDesired(name, desired, live)) {
        out[name] = desired[name];
        continue;
      }
      // Leave out Ids neither recorded nor declared (added out of band), so convergence never
      // deletes them.
      if (name === 'MetricsConfigurations' || name === 'InventoryConfigurations') {
        const named = new Set([
          ...recordedItems(recordedProperties?.[name]).keys(),
          ...recordedItems(desiredProperties?.[name]).keys(),
          ...[...(attemptedItems?.get(name) ?? [])].filter(isUsableAttemptedName),
        ]);
        const items = live[name];
        out[name] = Array.isArray(items)
          ? items.filter((item) => {
              const id = itemId(item);
              return id !== undefined && named.has(id);
            })
          : items;
        continue;
      }
      out[name] = live[name];
    }
    return out;
  }

  unsettledHeldItems(resourceType: string, name: string, live: unknown): string[] | undefined {
    if (resourceType !== 'AWS::S3Express::DirectoryBucket') return undefined;
    if (name !== 'MetricsConfigurations' && name !== 'InventoryConfigurations') return undefined;
    if (!Array.isArray(live)) return undefined;
    return live
      .map(itemId)
      .filter((id): id is string => id !== undefined && isUsableAttemptedName(id));
  }

  unsettledValueSettled(
    resourceType: string,
    name: string,
    desired: Record<string, unknown>,
    live: unknown
  ): boolean | undefined {
    return resourceType === 'AWS::S3Express::DirectoryBucket'
      ? directoryBucketUnsettledValueSettled(name, desired, live)
      : undefined;
  }

  getDriftUnorderedPaths(resourceType: string): string[] {
    if (resourceType !== 'AWS::S3Express::DirectoryBucket') return [];
    return ['MetricsConfigurations[]', 'InventoryConfigurations[]'];
  }

  canonicalizeDriftProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    if (resourceType !== 'AWS::S3Express::DirectoryBucket') return properties;
    return canonicalizeConfigurationsForDrift(properties);
  }

  ec2Client: EC2Client | undefined;
  s3ControlClient: S3ControlClient | undefined;
  readonly providerRegion = ambientRegion();

  constructor() {
    const awsClients = getAwsClients();
    this.s3Client = awsClients.s3;
    this.stsClient = awsClients.sts;
    // Test doubles may lack `credentialConfig`.
    this.credentialConfig =
      (awsClients as { credentialConfig?: CredentialConfig }).credentialConfig ?? {};
  }

  /**
   * No SDK 5xx retry: CreateBucket has no idempotency token. Use the shared client's region and
   * credentials; do not cache a rejected promise.
   */
  getCreateClient(): Promise<S3Client> {
    this.createClient ??= this.s3Client.config.region().then(
      (region) =>
        withoutServerErrorRetries(
          new S3Client({
            ...clientDefaultsFor(this.credentialConfig),
            ...s3ClientDefaults(),
            region,
          })
        ),
      (error: unknown) => {
        this.createClient = undefined;
        throw error;
      }
    );
    return this.createClient;
  }

  getEc2Client(): EC2Client {
    if (!this.ec2Client) {
      this.ec2Client = new EC2Client({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.ec2Client;
  }

  /** PutBucketTagging is not supported for directory buckets; tags go through S3 Control. */
  getS3ControlClient(): S3ControlClient {
    if (!this.s3ControlClient) {
      this.s3ControlClient = new S3ControlClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.s3ControlClient;
  }

  async getAzId(azName: string): Promise<string> {
    try {
      const response = await this.getEc2Client().send(
        new DescribeAvailabilityZonesCommand({
          ZoneNames: [azName],
        })
      );
      const azId = response.AvailabilityZones?.[0]?.ZoneId;
      if (azId) {
        this.logger.debug(`Resolved AZ name ${azName} → AZ ID ${azId}`);
        return azId;
      }
    } catch (error) {
      this.logger.debug(
        `Failed to resolve AZ ID for ${azName}: ${describeAwsFailure(error).detail}`
      );
    }
    return azName;
  }

  async getRegion(): Promise<string> {
    const region = await this.s3Client.config.region();
    return region || 'us-east-1';
  }

  async getAccountId(): Promise<string> {
    const identity = await this.stsClient.send(new GetCallerIdentityCommand({}));
    return identity.Account!;
  }

  async buildAttributes(bucketName: string): Promise<Record<string, unknown>> {
    return {
      Arn: await this.buildBucketArn(bucketName),
    };
  }

  async buildBucketArn(bucketName: string, accountId?: string): Promise<string> {
    const region = await this.getRegion();
    const account = accountId ?? (await this.getAccountId());
    const { partition } = derivePartitionAndUrlSuffix(region);
    return `arn:${partition}:s3express:${region}:${account}:bucket/${bucketName}`;
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  applyConfigurations(
    bucketName: string,
    desired: DesiredConfigurations,
    desiredRaw: Record<string, unknown>,
    previousRaw: Record<string, unknown>,
    creating: boolean,
    markUnsettled?: (key: string) => void
  ): Promise<void> {
    return applyConfigurations.call(
      this,
      bucketName,
      desired,
      desiredRaw,
      previousRaw,
      creating,
      markUnsettled
    );
  }

  deleteItemIdempotently(
    command: DeleteBucketMetricsConfigurationCommand | DeleteBucketInventoryConfigurationCommand
  ): Promise<void> {
    return deleteItemIdempotently.call(this, command);
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, properties, context);
  }

  deleteBucketWithEmptyRetry(
    logicalId: string,
    bucketName: string,
    allowAutoEmpty: boolean,
    maskSecrets: MaskerFn | undefined
  ): Promise<void> {
    return deleteBucketWithEmptyRetry.call(
      this,
      logicalId,
      bucketName,
      allowAutoEmpty,
      maskSecrets
    );
  }

  emptyBucket(bucketName: string, mask: MaskerFn): Promise<void> {
    return emptyBucket.call(this, bucketName, mask);
  }

  /** `LocationName` is omitted: no cheap API returns it, and a key absent from state never drifts. */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return this.readState(physicalId);
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::S3Express::DirectoryBucket' ? DIRECTORY_BUCKET_KEYS : [];
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::S3Express::DirectoryBucket') return undefined;
    if (!/^[a-z0-9][a-z0-9-]*--[a-z0-9-]+--x-s3$/.test(physicalId)) return undefined;
    return readAbsenceInRegion(
      this.s3Client,
      context.expectedRegion,
      async () => {
        await this.s3Client.send(new HeadBucketCommand({ Bucket: physicalId }));
        return false;
      },
      (error) => errorNamed(error, 'NotFound', 'NoSuchBucket')
    );
  }

  readState(physicalId: string): Promise<Record<string, unknown> | ResourceNotFound> {
    return readState.call(this, physicalId);
  }

  readEncryption(bucket: string): Promise<Record<string, unknown>> {
    return readEncryption.call(this, bucket);
  }

  readLifecycle(bucket: string): Promise<Record<string, unknown>> {
    return readLifecycle.call(this, bucket);
  }

  readMetrics(bucket: string): Promise<Array<Record<string, unknown>>> {
    return readMetrics.call(this, bucket);
  }

  readInventory(bucket: string): Promise<Array<Record<string, unknown>>> {
    return readInventory.call(this, bucket);
  }

  readTags(bucketName: string): Promise<Array<{ Key: string; Value: string }>> {
    return readTags.call(this, bucketName);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}
