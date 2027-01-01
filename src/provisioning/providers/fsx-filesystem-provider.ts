import {
  FSxClient,
  AssociateFileSystemAliasesCommand,
  DisassociateFileSystemAliasesCommand,
  type Alias,
  type CreateFileSystemLustreConfiguration,
  type CreateFileSystemWindowsConfiguration,
  type CreateFileSystemOntapConfiguration,
  type CreateFileSystemOpenZFSConfiguration,
  type SelfManagedActiveDirectoryConfiguration,
  type SelfManagedActiveDirectoryConfigurationUpdates,
  type DiskIopsConfiguration,
  type WindowsAuditLogCreateConfiguration,
  type WindowsFsrmConfiguration,
  type OpenZFSCreateRootVolumeConfiguration,
  type OpenZFSReadCacheConfiguration,
  type LustreFileSystemConfiguration,
  type DeleteFileSystemOpenZFSOption,
  type LustreLogCreateConfiguration,
  type WindowsFileSystemConfiguration,
  type OntapFileSystemConfiguration,
  type OpenZFSFileSystemConfiguration,
  type FileSystem,
} from '@aws-sdk/client-fsx';
import type { SdkWaitDeadline } from '../resource-timeout-registry.js';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import type { ResourceNotFound } from '../../types/resource.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceIdentityVerdict,
  CreateContext,
  UpdateContext,
} from '../../types/resource.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import {
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  VARIANT_CONFIG_KEY,
  type VariantFieldContext,
  TOP_LEVEL_IMMUTABLE_PROPS,
  TOP_LEVEL_LEFT_IN_PLACE_PROPS,
} from './fsx-filesystem/shared.js';
import {
  wrapStatusReasonError,
  wrapCaughtError,
  cleanupFailureText,
  getClient,
} from './fsx-filesystem/core.js';
import {
  create,
  createPreflight,
  toCreateLustreConfiguration,
  toLustreLogConfiguration,
  toCreateWindowsConfiguration,
  toCreateOntapConfiguration,
  toCreateOpenZFSConfiguration,
} from './fsx-filesystem/create.js';
import {
  toDiskIopsConfiguration,
  toSelfManagedAdConfiguration,
  toSelfManagedAdConfigurationUpdates,
  toWindowsAuditLogConfiguration,
  toWindowsFsrmConfiguration,
  toOpenZFSRootVolumeConfiguration,
  toOpenZFSReadCacheConfiguration,
} from './fsx-filesystem/mappers.js';
import { update } from './fsx-filesystem/update.js';
import {
  detectVariantConfigKey,
  computeVariantConfigDiff,
  unmappedMutableSubprop,
  applyLustreUpdateField,
  applyWindowsUpdateField,
  applyOntapUpdateField,
  applyOpenZFSUpdateField,
} from './fsx-filesystem/variant-diff.js';
import {
  applyAliasDelta,
  describeAliases,
  waitForNoAdministrativeAction,
  sendAliasCall,
  waitForAliases,
  applyTagDiff,
} from './fsx-filesystem/aliases.js';
import { deleteImpl, toDeleteOpenZFSOptions } from './fsx-filesystem/delete.js';
import {
  isSameResource,
  readFileSystemForIdentity,
  describeForPoll,
  waitForFileSystemAvailable,
  waitForUpdateActionComplete,
  waitForFileSystemDeleted,
  fileSystemExists,
  fileSystemsCreatedSince,
} from './fsx-filesystem/lifecycle.js';
import {
  buildAttributes,
  getAttribute,
  readLustreConfiguration,
  readWindowsConfiguration,
  readOntapConfiguration,
  readOpenZFSConfiguration,
  readDiskIopsConfiguration,
  canonicalizeDriftProperties,
  canonicalizeWindowsAliases,
  canonicalizeDriftPair,
  getDriftUnknownPaths,
  getDriftUnorderedPaths,
  readCurrentState,
  importImpl,
} from './fsx-filesystem/read-state.js';
import { readOpenZFSRootVolumeConfiguration } from './fsx-filesystem/root-volume.js';
import { type FailedReads, type OnInterrupt } from '../status-read-again.js';
export { VARIANT_MUTABLE_SUBPROPS, aliasDelta } from './fsx-filesystem/shared.js';

const FILE_SYSTEM_KEYS: readonly string[] = [
  'FileSystemType',
  'FileSystemTypeVersion',
  'KmsKeyId',
  'NetworkType',
  'StorageCapacity',
  'StorageType',
  'SubnetIds',
  'Tags',
];

export class FSxFileSystemProvider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set(['AWS::FSx::FileSystem']);
  readonly disableCcApiFallback = true;

  client: FSxClient | undefined;
  readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('FSxFileSystemProvider');
  /**
   * First send per ClientRequestToken: FSx may return an older file system, which must never be
   * recorded or deleted as ours.
   */
  readonly createTokenFirstSentAt = new Map<string, number>();

  readonly pollIntervalMs: number;
  readonly maxWaitMs: number;

  constructor(options?: { pollIntervalMs?: number; maxWaitMs?: number }) {
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxWaitMs = options?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  }

  wrapStatusReasonError(
    mask: MaskerFn | undefined,
    message: string | undefined,
    build: (text: string, cause: Error | undefined) => ProvisioningError
  ): ProvisioningError {
    return wrapStatusReasonError.call(this, mask, message, build);
  }

  wrapCaughtError(
    mask: MaskerFn | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    return wrapCaughtError.call(this, mask, error, build);
  }

  cleanupFailureText(head: string, error: unknown, mask: MaskerFn | undefined): string {
    return cleanupFailureText.call(this, head, error, mask);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::FSx::FileSystem',
      new Set([
        'BackupId',
        'FileSystemType',
        'FileSystemTypeVersion',
        'KmsKeyId',
        'LustreConfiguration',
        'NetworkType',
        'OntapConfiguration',
        'OpenZFSConfiguration',
        'SecurityGroupIds',
        'StorageCapacity',
        'StorageType',
        'SubnetIds',
        'Tags',
        'WindowsConfiguration',
      ]),
    ],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>();

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::FSx::FileSystem',
      new Set([
        ...TOP_LEVEL_IMMUTABLE_PROPS,
        'Tags',
        ...TOP_LEVEL_LEFT_IN_PLACE_PROPS,
        ...Object.values(VARIANT_CONFIG_KEY),
      ]),
    ],
  ]);

  getClient(): FSxClient {
    return getClient.call(this);
  }

  getMinResourceTimeoutMs(): number {
    return this.maxWaitMs;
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

  toCreateLustreConfiguration(
    config: Record<string, unknown> | undefined
  ): CreateFileSystemLustreConfiguration | undefined {
    return toCreateLustreConfiguration.call(this, config);
  }

  toLustreLogConfiguration(
    config: Record<string, unknown> | undefined
  ): LustreLogCreateConfiguration | undefined {
    return toLustreLogConfiguration.call(this, config);
  }

  toCreateWindowsConfiguration(
    config: Record<string, unknown> | undefined
  ): CreateFileSystemWindowsConfiguration | undefined {
    return toCreateWindowsConfiguration.call(this, config);
  }

  toCreateOntapConfiguration(
    config: Record<string, unknown> | undefined
  ): CreateFileSystemOntapConfiguration | undefined {
    return toCreateOntapConfiguration.call(this, config);
  }

  toCreateOpenZFSConfiguration(
    config: Record<string, unknown> | undefined
  ): CreateFileSystemOpenZFSConfiguration | undefined {
    return toCreateOpenZFSConfiguration.call(this, config);
  }

  toDiskIopsConfiguration(
    config: Record<string, unknown> | undefined
  ): DiskIopsConfiguration | undefined {
    return toDiskIopsConfiguration.call(this, config);
  }

  toSelfManagedAdConfiguration(
    config: Record<string, unknown> | undefined
  ): SelfManagedActiveDirectoryConfiguration | undefined {
    return toSelfManagedAdConfiguration.call(this, config);
  }

  toSelfManagedAdConfigurationUpdates(
    config: Record<string, unknown> | undefined
  ): SelfManagedActiveDirectoryConfigurationUpdates | undefined {
    return toSelfManagedAdConfigurationUpdates.call(this, config);
  }

  toWindowsAuditLogConfiguration(
    config: Record<string, unknown> | undefined
  ): WindowsAuditLogCreateConfiguration | undefined {
    return toWindowsAuditLogConfiguration.call(this, config);
  }

  toWindowsFsrmConfiguration(
    config: Record<string, unknown> | undefined
  ): WindowsFsrmConfiguration | undefined {
    return toWindowsFsrmConfiguration.call(this, config);
  }

  toOpenZFSRootVolumeConfiguration(
    config: Record<string, unknown> | undefined
  ): OpenZFSCreateRootVolumeConfiguration | undefined {
    return toOpenZFSRootVolumeConfiguration.call(this, config);
  }

  toOpenZFSReadCacheConfiguration(
    config: Record<string, unknown> | undefined
  ): OpenZFSReadCacheConfiguration | undefined {
    return toOpenZFSReadCacheConfiguration.call(this, config);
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

  detectVariantConfigKey(
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>
  ): string | undefined {
    return detectVariantConfigKey.call(this, properties, previousProperties);
  }

  computeVariantConfigDiff(
    resourceType: string,
    logicalId: string,
    configKey: string,
    next: Record<string, unknown>,
    prev: Record<string, unknown>
  ): {
    diff: Record<string, unknown>;
    hasMutableDiff: boolean;
    leftInPlace: string[];
    aliases: { add: string[]; remove: string[] };
  } {
    return computeVariantConfigDiff.call(this, resourceType, logicalId, configKey, next, prev);
  }

  unmappedMutableSubprop(ctx: VariantFieldContext, key: string): never {
    return unmappedMutableSubprop.call(this, ctx, key);
  }

  applyLustreUpdateField(
    ctx: VariantFieldContext,
    key: string,
    next: unknown,
    diff: Record<string, unknown>
  ): boolean {
    return applyLustreUpdateField.call(this, ctx, key, next, diff);
  }

  applyWindowsUpdateField(
    ctx: VariantFieldContext,
    key: string,
    next: unknown,
    diff: Record<string, unknown>
  ): boolean {
    return applyWindowsUpdateField.call(this, ctx, key, next, diff);
  }

  applyOntapUpdateField(
    ctx: VariantFieldContext,
    key: string,
    next: unknown,
    prev: unknown,
    diff: Record<string, unknown>
  ): boolean {
    return applyOntapUpdateField.call(this, ctx, key, next, prev, diff);
  }

  applyOpenZFSUpdateField(
    ctx: VariantFieldContext,
    key: string,
    next: unknown,
    prev: unknown,
    diff: Record<string, unknown>
  ): boolean {
    return applyOpenZFSUpdateField.call(this, ctx, key, next, prev, diff);
  }

  applyAliasDelta(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    delta: { add: string[]; remove: string[] },
    deadline: SdkWaitDeadline
  ): Promise<void> {
    return applyAliasDelta.call(this, physicalId, logicalId, resourceType, delta, deadline);
  }

  describeAliases(physicalId: string): Promise<Alias[]> {
    return describeAliases.call(this, physicalId);
  }

  waitForNoAdministrativeAction(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    deadline: SdkWaitDeadline
  ): Promise<void> {
    return waitForNoAdministrativeAction.call(this, physicalId, logicalId, resourceType, deadline);
  }

  sendAliasCall(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    command: () => AssociateFileSystemAliasesCommand | DisassociateFileSystemAliasesCommand,
    deadline: SdkWaitDeadline
  ): Promise<void> {
    return sendAliasCall.call(this, physicalId, logicalId, resourceType, command, deadline);
  }

  waitForAliases(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: string[],
    target: 'AVAILABLE' | 'gone',
    deadline: SdkWaitDeadline
  ): Promise<void> {
    return waitForAliases.call(this, physicalId, logicalId, resourceType, names, target, deadline);
  }

  applyTagDiff(
    physicalId: string,
    resourceType: string,
    logicalId: string,
    nextTags: unknown,
    prevTags: unknown
  ): Promise<void> {
    return applyTagDiff.call(this, physicalId, resourceType, logicalId, nextTags, prevTags);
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

  toDeleteOpenZFSOptions(
    properties: Record<string, unknown> | undefined
  ): DeleteFileSystemOpenZFSOption[] | undefined {
    return toDeleteOpenZFSOptions.call(this, properties);
  }

  isSameResource(
    journaledPhysicalId: string,
    record: { physicalId: string },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict> {
    return isSameResource.call(this, journaledPhysicalId, record, resourceType, context);
  }

  findCreatedSince(
    resourceType: string,
    sentAt: number
  ): Promise<Array<{ id: string; afterSend: boolean }>> {
    return fileSystemsCreatedSince.call(this, resourceType, sentAt);
  }

  createdResourceExists(resourceType: string, physicalId: string): Promise<boolean> {
    return fileSystemExists.call(this, resourceType, physicalId);
  }

  readFileSystemForIdentity(
    fileSystemId: string
  ): Promise<{ id: string; lifecycle: string | undefined } | undefined> {
    return readFileSystemForIdentity.call(this, fileSystemId);
  }

  describeForPoll(
    fileSystemId: string,
    transientState: FailedReads,
    onInterrupt: OnInterrupt
  ): Promise<FileSystem | undefined> {
    return describeForPoll.call(this, fileSystemId, transientState, onInterrupt);
  }

  waitForFileSystemAvailable(
    fileSystemId: string,
    logicalId: string,
    resourceType: string,
    mask?: MaskerFn
  ): Promise<FileSystem> {
    return waitForFileSystemAvailable.call(this, fileSystemId, logicalId, resourceType, mask);
  }

  waitForUpdateActionComplete(
    fileSystemId: string,
    logicalId: string,
    resourceType: string,
    actionThresholdMs: number | 'prior',
    requireActionObservation: boolean,
    deadline: SdkWaitDeadline,
    mask?: MaskerFn
  ): Promise<FileSystem> {
    return waitForUpdateActionComplete.call(
      this,
      fileSystemId,
      logicalId,
      resourceType,
      actionThresholdMs,
      requireActionObservation,
      deadline,
      mask
    );
  }

  waitForFileSystemDeleted(
    fileSystemId: string,
    logicalId: string,
    resourceType: string,
    mask?: MaskerFn
  ): Promise<void> {
    return waitForFileSystemDeleted.call(this, fileSystemId, logicalId, resourceType, mask);
  }

  buildAttributes(fs: FileSystem): Record<string, unknown> {
    return buildAttributes.call(this, fs);
  }

  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return getAttribute.call(this, physicalId, _resourceType, attributeName);
  }

  readLustreConfiguration(lustre: LustreFileSystemConfiguration): Record<string, unknown> {
    return readLustreConfiguration.call(this, lustre);
  }

  readWindowsConfiguration(windows: WindowsFileSystemConfiguration): Record<string, unknown> {
    return readWindowsConfiguration.call(this, windows);
  }

  readOntapConfiguration(ontap: OntapFileSystemConfiguration): Record<string, unknown> {
    return readOntapConfiguration.call(this, ontap);
  }

  readOpenZFSConfiguration(openzfs: OpenZFSFileSystemConfiguration): Record<string, unknown> {
    return readOpenZFSConfiguration.call(this, openzfs);
  }

  readDiskIopsConfiguration(
    diskIops: DiskIopsConfiguration | undefined
  ): Record<string, unknown> | undefined {
    return readDiskIopsConfiguration.call(this, diskIops);
  }

  readOpenZFSRootVolumeConfiguration(
    rootVolumeId: string,
    declared: Record<string, unknown>
  ): Promise<Record<string, unknown> | undefined> {
    return readOpenZFSRootVolumeConfiguration.call(this, rootVolumeId, declared);
  }

  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeDriftPair.call(this, resourceType, baseline, aws, properties);
  }

  canonicalizeDriftProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeDriftProperties.call(this, resourceType, properties);
  }

  canonicalizeWindowsAliases(properties: Record<string, unknown>): Record<string, unknown> {
    return canonicalizeWindowsAliases.call(this, properties);
  }

  getDriftUnknownPaths(resourceType: string): string[] {
    return getDriftUnknownPaths.call(this, resourceType);
  }

  getDriftUnorderedPaths(resourceType: string): string[] {
    return getDriftUnorderedPaths.call(this, resourceType);
  }

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, resourceType, properties);
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::FSx::FileSystem' ? FILE_SYSTEM_KEYS : [];
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}
