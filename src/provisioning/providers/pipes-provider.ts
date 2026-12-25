import {
  PipesClient,
  DescribePipeCommand,
  NotFoundException,
  type DescribePipeCommandOutput,
  type PipeLogConfigurationParameters,
} from '@aws-sdk/client-pipes';
import type { ResourceNotFound } from '../../types/resource.js';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import type { ProvisioningError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import type { DeleteContext } from '../region-check.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { definedAttributes } from '../attribute-map.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  UpdateContext,
  ResourceIdentityVerdict,
} from '../../types/resource.js';
import { asRecord } from './pipes/shared.js';
import { PIPE_UNORDERED_PATHS, canonicalPipeTimestamps } from './pipes/readback-params.js';
import { canonicalPipeLogOff } from './pipes/log-off.js';
import { create, createPreflight, retireFailedCreate } from './pipes/create.js';
import { waitForSettled } from './pipes/settle.js';
import { update } from './pipes/update.js';
import { deleteImpl } from './pipes/delete.js';
import { isSameResource, resourceIdentity } from './pipes/identity.js';
import {
  getAttribute,
  readCurrentState,
  importImpl,
  unsettledInTransition,
  readUnsettled,
} from './pipes/read-state.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';

export { toUpdateSourceParameters } from './pipes/shared.js';

export interface PipesProviderOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const PIPE_KEYS: readonly string[] = [
  'Description',
  'DesiredState',
  'Enrichment',
  'EnrichmentParameters',
  'KmsKeyIdentifier',
  'LogConfiguration',
  'Name',
  'RoleArn',
  'Source',
  'SourceParameters',
  'Tags',
  'Target',
  'TargetParameters',
];

export class PipesPipeProvider implements ResourceProvider {
  private client: PipesClient | undefined;
  private createClient: PipesClient | undefined;
  private readonly providerRegion = ambientRegion();
  readonly logger: ConsoleLogger = getLogger().child('PipesPipeProvider');

  wrapCaughtError(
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
  private readonly options: PipesProviderOptions;
  readonly sleep = (ms: number): Promise<void> =>
    this.options.sleep ? this.options.sleep(ms) : deadlineSleep(ms);
  readonly now = (): number => (this.options.now ? this.options.now() : Date.now());

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Pipes::Pipe',
      new Set([
        'Name',
        'Description',
        'DesiredState',
        'Source',
        'SourceParameters',
        'Enrichment',
        'EnrichmentParameters',
        'Target',
        'TargetParameters',
        'RoleArn',
        'LogConfiguration',
        'KmsKeyIdentifier',
        'Tags',
      ]),
    ],
  ]);

  removalDefaults = new Map<string, ReadonlyMap<string, unknown>>([
    [
      'AWS::Pipes::Pipe',
      new Map<string, unknown>([
        ['Description', ''],
        ['Enrichment', ''],
        ['DesiredState', 'RUNNING'],
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Pipes::Pipe',
      new Set([
        'SourceParameters',
        'Tags',
        'EnrichmentParameters',
        'TargetParameters',
        'KmsKeyIdentifier',
        'LogConfiguration',
      ]),
    ],
  ]);

  constructor(options: PipesProviderOptions = {}) {
    this.options = options;
  }

  getClient(): PipesClient {
    if (!this.client) {
      this.client = new PipesClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
      this.createClient = withoutServerErrorRetries(
        new PipesClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.client;
  }

  /**
   * CreatePipe has no idempotency token, so this client must not let the SDK replay a 5xx (it
   * would hit "already exists").
   */
  getCreateClient(): PipesClient {
    this.getClient();
    return this.createClient as PipesClient;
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
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, _properties, context);
  }

  logGoneOnDelete(logicalId: string, physicalId: string, context: DeleteContext | undefined): void {
    if (context?.failedCreateOrphan === true) {
      this.logger.info(
        safeMsg`  Pipe ${physicalId} (${logicalId}), which a failed deploy created, is already gone; nothing to delete`
      );
    } else {
      this.logger.debug(
        safeMsg`Pipe ${logicalId} already deleted (not found), treating as success`
      );
    }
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

  async describeIfExists(name: string): Promise<DescribePipeCommandOutput | undefined> {
    try {
      return await this.describe(name);
    } catch (error) {
      if (error instanceof NotFoundException) return undefined;
      throw error;
    }
  }

  getAttribute(
    physicalId: string,
    resourceType: string,
    attributeName: string,
    logicalId: string
  ): Promise<unknown> {
    return getAttribute.call(this, physicalId, resourceType, attributeName, logicalId);
  }

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, _resourceType);
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::Pipes::Pipe' ? PIPE_KEYS : [];
  }

  getDriftUnorderedPaths(): string[] {
    return [...PIPE_UNORDERED_PATHS];
  }

  canonicalizeDriftProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalPipeLogOff(canonicalPipeTimestamps(properties));
  }

  canonicalizeUnsettledProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalPipeLogOff(canonicalPipeTimestamps(properties));
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  async describe(name: string): Promise<DescribePipeCommandOutput> {
    return this.getClient().send(new DescribePipeCommand({ Name: name }));
  }

  attributesOf(r: DescribePipeCommandOutput): Record<string, unknown> {
    return definedAttributes({
      Arn: r.Arn,
      CurrentState: r.CurrentState,
      StateReason: r.StateReason,
      CreationTime: r.CreationTime?.toISOString(),
      LastModifiedTime: r.LastModifiedTime?.toISOString(),
    });
  }

  /** {} means no logging; AWS rejects it without Level, so send Level OFF. */
  logConfigurationOf(value: unknown): PipeLogConfigurationParameters {
    const config = asRecord(value);
    if (config && Object.keys(config).length === 0) return { Level: 'OFF' };
    return value as PipeLogConfigurationParameters;
  }

  changedPipeFields(desired: Record<string, unknown>, previous: Record<string, unknown>): string[] {
    const keys = new Set([...Object.keys(desired), ...Object.keys(previous)]);
    keys.delete('Tags');
    return [...keys].filter(
      (key) => JSON.stringify(desired[key]) !== JSON.stringify(previous[key])
    );
  }

  unsettledInTransition(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    names: ReadonlySet<string>
  ): Promise<ReadonlySet<string>> {
    return unsettledInTransition.call(this, physicalId, _logicalId, _resourceType, names);
  }

  readUnsettled(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readUnsettled.call(this, physicalId, logicalId, resourceType, names);
  }

  async readStateForDelete(name: string): Promise<string | undefined> {
    try {
      return (await this.describe(name)).CurrentState ?? 'UNKNOWN';
    } catch (error) {
      if (error instanceof NotFoundException) return undefined;
      throw error;
    }
  }

  waitForSettled(
    name: string,
    logicalId: string,
    resourceType: string,
    phase: 'create' | 'update',
    mask: MaskerFn,
    modifiedAt?: Date
  ): Promise<DescribePipeCommandOutput> {
    return waitForSettled.call(this, name, logicalId, resourceType, phase, mask, modifiedAt);
  }

  retireFailedCreate(
    name: string,
    logicalId: string,
    resourceType: string,
    error: unknown,
    mask: MaskerFn,
    createdIdentity: string | undefined,
    cleanup?: { gone: boolean }
  ): Promise<Error> {
    return retireFailedCreate.call(
      this,
      name,
      logicalId,
      resourceType,
      error,
      mask,
      createdIdentity,
      cleanup
    );
  }
}
