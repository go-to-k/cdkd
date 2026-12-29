import {
  LambdaClient,
  type FunctionConfiguration,
  type FunctionScalingConfig,
  type FunctionCode,
  type VpcConfig,
} from '@aws-sdk/client-lambda';
import { EC2Client } from '@aws-sdk/client-ec2';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { LambdaCreateClientCache } from './lambda-create-client.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  UpdateContext,
  ResourceNotFound,
  ResourceIdentityVerdict,
  ReadCurrentStateContext,
} from '../../types/resource.js';
import type { MaskedLogSinks } from '../masked-retry-logger.js';
import {
  create,
  createPreflight,
  applyPostCreateConfig,
  putRuntimeManagementConfig,
  waitForLatestPublishedSettled,
  putFunctionScalingConfig,
} from './lambda-function/create.js';
import { wrapMaskedError, wrapStatusReasonError } from './lambda-function/errors.js';
import {
  update,
  applyTagDiff,
  waitForFunctionUpdated,
  waitForFunctionActive,
  waitForLambdaUpdateCompleted,
} from './lambda-function/update.js';
import {
  deleteImpl,
  waitForFunctionGone,
  cleanupLambdaEnis,
  deleteEniWithRetry,
  listLambdaEnis,
  logFunctionGone,
} from './lambda-function/delete.js';
import {
  buildVpcConfig,
  buildVpcConfigForUpdate,
  normalizeEnvironmentForUpdate,
  hasVpcConfig,
} from './lambda-function/vpc.js';
import { completeLegacyReadbackBaseline } from './lambda-function/legacy-baseline.js';
import { buildCode, createZipFromInlineCode, crc32 } from './lambda-function/code.js';
import {
  isSameResource,
  resourceIdentity,
  readFunctionIfExists,
  getAttribute,
  importImpl,
} from './lambda-function/identity.js';
import {
  readUnsettled,
  createPendingStatus,
  unsettledInTransition,
  readCurrentState,
  unsetReadSpellings,
} from './lambda-function/read-state.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';
export { inlineCodeFileNameForRuntime } from './lambda-function/shared.js';

// Omits RecursiveLoop / RuntimeManagementConfig: their reads can drop the key on not-found, then
// report AWS defaults.
const FUNCTION_READBACK_KEYS = [
  'AcceleratorConfig',
  'Architectures',
  'CapacityProviderConfig',
  'Code',
  'CodeSigningConfigArn',
  'DeadLetterConfig',
  'Description',
  'DurableConfig',
  'Environment',
  'EphemeralStorage',
  'FileSystemConfigs',
  'FunctionName',
  'FunctionScalingConfig',
  'Handler',
  'ImageConfig',
  'KmsKeyArn',
  'Layers',
  'LoggingConfig',
  'MemorySize',
  'PackageType',
  'ReservedConcurrentExecutions',
  'Role',
  'Runtime',
  'RuntimeConfig',
  'Tags',
  'TenancyConfig',
  'Timeout',
  'TracingConfig',
  'VpcConfig',
] as const;

export class LambdaFunctionProvider implements ResourceProvider {
  readonly marksEveryWrite = true;
  lambdaClient: LambdaClient;
  /** CreateFunction must go through this client, which refuses the SDK retry of a 5xx. */
  readonly createClient = new LambdaCreateClientCache(() => this.lambdaClient);
  ec2Client: EC2Client;
  logger: ConsoleLogger = getLogger().child('LambdaFunctionProvider');
  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Lambda::Function',
      new Set([
        'FunctionName',
        'Code',
        'Role',
        'Tags',
        'Handler',
        'Runtime',
        'Timeout',
        'MemorySize',
        'Description',
        'Environment',
        'Layers',
        'Architectures',
        'PackageType',
        'TracingConfig',
        'EphemeralStorage',
        'VpcConfig',
        'DeadLetterConfig',
        'KmsKeyArn',
        'FileSystemConfigs',
        'ImageConfig',
        'SnapStart',
        'LoggingConfig',
        'RecursiveLoop',
        'ReservedConcurrentExecutions',
        'CodeSigningConfigArn',
        'RuntimeManagementConfig',
        'DurableConfig',
        'TenancyConfig',
        'CapacityProviderConfig',
        'FunctionScalingConfig',
        'PublishToLatestPublished',
        'RuntimeConfig',
        'AcceleratorConfig',
      ]),
    ],
  ]);

  /**
   * An absent field in UpdateFunctionConfiguration means "no change", so a removal must send the
   * default.
   */
  removalDefaults = new Map<string, ReadonlyMap<string, unknown>>([
    [
      'AWS::Lambda::Function',
      new Map<string, unknown>([
        ['Timeout', 3],
        ['MemorySize', 128],
        ['Description', ''],
        ['Environment', { Variables: {} }],
        ['Layers', []],
        ['TracingConfig', { Mode: 'PassThrough' }],
        ['EphemeralStorage', { Size: 512 }],
        ['DeadLetterConfig', { TargetArn: '' }],
        ['KmsKeyArn', ''],
        ['FileSystemConfigs', []],
        ['ImageConfig', {}],
        ['SnapStart', { ApplyOn: 'None' }],
        ['LoggingConfig', { LogFormat: 'Text' }],
        ['RecursiveLoop', 'Terminate'],
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Lambda::Function',
      new Set([
        'Handler',
        'Code',
        'Role',
        'Runtime',
        'FunctionName',
        'PackageType',
        'TenancyConfig',
        'DurableConfig',
        'Tags',
        'Architectures',
        'VpcConfig',
        'ReservedConcurrentExecutions',
        'CodeSigningConfigArn',
        'RuntimeManagementConfig',
        'CapacityProviderConfig',
        'FunctionScalingConfig',
        'PublishToLatestPublished',
        'RuntimeConfig',
        'AcceleratorConfig',
      ]),
    ],
  ]);

  readonly cleanupDeleteRetryDelayMs: number = 2000;

  readonly eniWaitTimeoutMs: number = 10 * 60 * 1000;
  readonly eniWaitInitialDelayMs: number = 10_000;
  readonly eniWaitMaxDelayMs: number = 10_000;

  readonly functionUpdateMaxWaitSeconds: number = 10 * 60;
  readonly latestPublishedPollMs: number = 3000;
  readonly latestPublishedDeadlineMarginMs: number = 15_000;

  // DescribeNetworkInterfaces can return empty right after detach although ENIs exist; ENI release
  // can take 5-30 minutes.
  readonly eniInitialSleepMs: number = 10_000;
  readonly eniDeleteRetryBudgetMs: number = 30 * 60 * 1000;
  readonly eniDeleteRetryIntervalMs: number = 15_000;
  // The ENI budget equals the default resource deadline, so end this much earlier to reach the
  // give-up instead of failing.
  readonly eniDeadlineMarginMs: number = 2 * 60 * 1000;

  constructor() {
    const awsClients = getAwsClients();
    this.lambdaClient = awsClients.lambda;
    this.ec2Client = awsClients.ec2;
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

  wrapMaskedError(
    log: MaskedLogSinks,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    return wrapMaskedError.call(this, log, error, build);
  }

  applyPostCreateConfig(
    send: () => Promise<unknown>,
    ctx: {
      apiName: string;
      propertyName: string;
      logicalId: string;
      resourceType: string;
      functionName: string;
      log: MaskedLogSinks;
      cleanup: { deleted: boolean };
      awaitGone: boolean;
    }
  ): Promise<void> {
    return applyPostCreateConfig.call(this, send, ctx);
  }

  putRuntimeManagementConfig(functionName: string, config: Record<string, unknown>): Promise<void> {
    return putRuntimeManagementConfig.call(this, functionName, config);
  }

  waitForLatestPublishedSettled(
    target: { logicalId: string; resourceType: string; functionName: string },
    log: MaskedLogSinks,
    phase: 'before' | 'after'
  ): Promise<void> {
    return waitForLatestPublishedSettled.call(this, target, log, phase);
  }

  wrapStatusReasonError(
    target: { logicalId: string; resourceType: string; functionName: string },
    log: MaskedLogSinks,
    cfg: FunctionConfiguration
  ): ProvisioningError {
    return wrapStatusReasonError.call(this, target, log, cfg);
  }

  putFunctionScalingConfig(
    target: { logicalId: string; resourceType: string; functionName: string },
    log: MaskedLogSinks,
    config: FunctionScalingConfig | undefined
  ): Promise<void> {
    return putFunctionScalingConfig.call(this, target, log, config);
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

  waitForFunctionGone(
    target: { logicalId: string; resourceType: string; functionName: string },
    log: MaskedLogSinks
  ): Promise<void> {
    return waitForFunctionGone.call(this, target, log);
  }

  buildVpcConfig(raw: unknown): VpcConfig | undefined {
    return buildVpcConfig.call(this, raw);
  }

  buildVpcConfigForUpdate(newRaw: unknown, previousRaw: unknown): VpcConfig | undefined {
    return buildVpcConfigForUpdate.call(this, newRaw, previousRaw);
  }

  normalizeEnvironmentForUpdate(
    environment: { Variables?: Record<string, string> } | undefined
  ): { Variables?: Record<string, string> } | undefined {
    return normalizeEnvironmentForUpdate.call(this, environment);
  }

  hasVpcConfig(raw: unknown): boolean {
    return hasVpcConfig.call(this, raw);
  }

  applyTagDiff(
    functionArn: string | undefined,
    functionName: string,
    resourceType: string,
    logicalId: string,
    oldTagsRaw: unknown,
    newTagsRaw: unknown,
    log: MaskedLogSinks,
    unsettled?: {
      forceUpsert: boolean;
      beforeWrite: () => void;
      send?: <T>(call: () => Promise<T>) => Promise<T>;
    }
  ): Promise<void> {
    return applyTagDiff.call(
      this,
      functionArn,
      functionName,
      resourceType,
      logicalId,
      oldTagsRaw,
      newTagsRaw,
      log,
      unsettled
    );
  }

  waitForFunctionUpdated(
    logicalId: string,
    resourceType: string,
    functionName: string,
    log: MaskedLogSinks
  ): Promise<void> {
    return waitForFunctionUpdated.call(this, logicalId, resourceType, functionName, log);
  }

  waitForFunctionActive(
    logicalId: string,
    resourceType: string,
    functionName: string,
    log: MaskedLogSinks,
    maxWaitSeconds: number
  ): Promise<void> {
    return waitForFunctionActive.call(
      this,
      logicalId,
      resourceType,
      functionName,
      log,
      maxWaitSeconds
    );
  }

  waitForLambdaUpdateCompleted(functionName: string): Promise<void> {
    return waitForLambdaUpdateCompleted.call(this, functionName);
  }

  cleanupLambdaEnis(functionName: string, deadline: number): Promise<void> {
    return cleanupLambdaEnis.call(this, functionName, deadline);
  }

  deleteEniWithRetry(eniId: string, functionName: string, deadline: number): Promise<void> {
    return deleteEniWithRetry.call(this, eniId, functionName, deadline);
  }

  listLambdaEnis(functionName: string): Promise<{ id: string; status: string }[]> {
    return listLambdaEnis.call(this, functionName);
  }

  sleep(ms: number): Promise<void> {
    return deadlineSleep(ms);
  }

  buildCode(code: Record<string, unknown>, runtime: string | undefined): FunctionCode {
    return buildCode.call(this, code, runtime);
  }

  createZipFromInlineCode(code: string, runtime: string | undefined): Uint8Array {
    return createZipFromInlineCode.call(this, code, runtime);
  }

  crc32(data: Buffer): number {
    return crc32.call(this, data);
  }

  logFunctionGone(logicalId: string, physicalId: string, context: DeleteContext | undefined): void {
    return logFunctionGone.call(this, logicalId, physicalId, context);
  }

  isSameResource(
    journaledPhysicalId: string,
    record: { physicalId: string },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict> {
    return isSameResource.call(this, journaledPhysicalId, record, resourceType, context);
  }

  resourceIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<string | ResourceNotFound | undefined> {
    return resourceIdentity.call(this, physicalId, resourceType, context);
  }

  readFunctionIfExists(
    functionName: string
  ): Promise<{ arn: string; lastModified: string | undefined } | undefined> {
    return readFunctionIfExists.call(this, functionName);
  }

  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return getAttribute.call(this, physicalId, _resourceType, attributeName);
  }

  readUnsettled(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readUnsettled.call(this, physicalId, logicalId, resourceType, names);
  }

  createPendingStatus(physicalId: string): Promise<string | undefined> {
    return createPendingStatus.call(this, physicalId);
  }

  unsettledInTransition(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    names: ReadonlySet<string>
  ): Promise<ReadonlySet<string>> {
    return unsettledInTransition.call(this, physicalId, _logicalId, _resourceType, names);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return FUNCTION_READBACK_KEYS;
  }

  readUnsetSpellings(
    resourceType: string,
    read?: Readonly<Record<string, unknown>>
  ): Readonly<Record<string, unknown>> {
    return unsetReadSpellings(this.removalDefaults.get(resourceType), read);
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, resourceType, properties, context);
  }

  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return completeLegacyReadbackBaseline.call(this, resourceType, baseline, aws, properties);
  }

  /** Do not widen to all of `Code`: ImageUri and SourceKMSKeyArn are readable. */
  getDriftUnknownPaths(): string[] {
    return [
      'Code.S3Bucket',
      'Code.S3Key',
      'Code.S3ObjectVersion',
      'Code.S3ObjectStorageMode',
      'Code.ZipFile',
      'PublishToLatestPublished',
    ];
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}
