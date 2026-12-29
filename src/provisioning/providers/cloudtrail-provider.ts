import { CloudTrailClient } from '@aws-sdk/client-cloudtrail';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { UNORDERED_LIST_BLOCKS } from './cloudtrail/shared.js';
import { wrapCaughtError, create, createPreflight } from './cloudtrail/core.js';
import { update } from './cloudtrail/update.js';
import { deleteImpl } from './cloudtrail/delete.js';
import { applyTagDiff } from './cloudtrail/tags.js';
import {
  canonicalizeDriftPair,
  readCurrentState,
  importImpl,
  readLiveForRecord,
  readResourceAbsence,
} from './cloudtrail/read-state.js';

export class CloudTrailProvider implements ResourceProvider {
  client: CloudTrailClient | undefined;
  createClient: CloudTrailClient | undefined;
  readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('CloudTrailProvider');

  wrapCaughtError(
    mask: MaskerFn | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    return wrapCaughtError.call(this, mask, error, build);
  }

  /**
   * The update API keeps an absent field's live value, so a removed property is reset to its CFn
   * default.
   */
  removalDefaults = new Map<string, ReadonlyMap<string, unknown>>([
    [
      'AWS::CloudTrail::Trail',
      new Map<string, unknown>([
        ['IsMultiRegionTrail', false],
        ['EnableLogFileValidation', false],
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::CloudTrail::Trail',
      new Set<string>([
        'S3BucketName',
        'IsLogging',
        'TrailName',
        'S3KeyPrefix',
        'SnsTopicName',
        'KMSKeyId',
        'CloudWatchLogsLogGroupArn',
        'CloudWatchLogsRoleArn',
        'EventSelectors',
        'AdvancedEventSelectors',
        'InsightSelectors',
        'AggregationConfigurations',
        'Tags',
        'IncludeGlobalServiceEvents',
        'IsOrganizationTrail',
        'RecursiveLogging',
      ]),
    ],
  ]);

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::CloudTrail::Trail',
      new Set([
        'S3BucketName',
        'TrailName',
        'S3KeyPrefix',
        'IsMultiRegionTrail',
        'IncludeGlobalServiceEvents',
        'EnableLogFileValidation',
        'IsLogging',
        'Tags',
        'CloudWatchLogsLogGroupArn',
        'CloudWatchLogsRoleArn',
        'KMSKeyId',
        'SnsTopicName',
        'EventSelectors',
        'InsightSelectors',
        'IsOrganizationTrail',
        'AdvancedEventSelectors',
        'AggregationConfigurations',
        'RecursiveLogging',
      ]),
    ],
  ]);

  getClient(): CloudTrailClient {
    if (!this.client) {
      this.client = new CloudTrailClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
      this.createClient = withoutServerErrorRetries(
        new CloudTrailClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.client;
  }

  /**
   * CreateTrail has no idempotency token: no SDK 5xx retry, or the replay collides. Never adopt by
   * name.
   */
  getCreateClient(): CloudTrailClient {
    this.getClient();
    return this.createClient as CloudTrailClient;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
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

  readLiveForRecord(
    physicalId: string,
    resourceType: string
  ): Promise<Record<string, unknown> | undefined> {
    return readLiveForRecord.call(this, physicalId, resourceType);
  }

  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeDriftPair.call(this, resourceType, baseline, aws, properties);
  }

  getDriftUnorderedPaths(resourceType: string): string[] {
    if (resourceType !== 'AWS::CloudTrail::Trail') return [];
    return [...UNORDERED_LIST_BLOCKS];
  }

  getAttribute(
    _physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    return Promise.resolve(attributeName);
  }

  applyTagDiff(
    trailArn: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown
  ): Promise<void> {
    return applyTagDiff.call(this, trailArn, resourceType, logicalId, oldTagsRaw, newTagsRaw);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return TRAIL_READBACK_KEYS;
  }
  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, _resourceType);
  }

  readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    return readResourceAbsence.call(this, physicalId, resourceType, context);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}

const TRAIL_READBACK_KEYS = [
  'AdvancedEventSelectors',
  'AggregationConfigurations',
  'CloudWatchLogsLogGroupArn',
  'CloudWatchLogsRoleArn',
  'EnableLogFileValidation',
  'EventSelectors',
  'IncludeGlobalServiceEvents',
  'InsightSelectors',
  'IsLogging',
  'IsMultiRegionTrail',
  'IsOrganizationTrail',
  'KMSKeyId',
  'RecursiveLogging',
  'S3BucketName',
  'S3KeyPrefix',
  'SnsTopicName',
  'Tags',
  'TrailName',
] as const;
