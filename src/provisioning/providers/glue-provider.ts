import type { ReadCurrentStateContext } from '../../types/resource.js';
import { GlueClient } from '@aws-sdk/client-glue';
import { STSClient } from '@aws-sdk/client-sts';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  UpdateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { type Mixin, installMethods } from './glue/mixins.js';
import { databaseMethods } from './glue/database.js';
import { tableWriteMethods } from './glue/table-write.js';
import { tableReadMethods } from './glue/table-read.js';
import {
  workflowMethods,
  workflowWrapMaskedError,
  workflowGetClient,
  workflowGetCreateClient,
  workflowCreate,
  workflowUpdate,
  workflowDelete,
  workflowGetAttribute,
  workflowReadCurrentState,
  workflowImport,
} from './glue/workflow.js';
import {
  crawlerMethods,
  crawlerWrapMaskedError,
  CRAWLER_LEFT_IN_PLACE_ON_REMOVAL,
  crawlerGetClient,
  crawlerGetCreateClient,
  crawlerGetStsClient,
  crawlerCreate,
  crawlerUpdate,
  crawlerDelete,
  crawlerGetAttribute,
  crawlerReadCurrentState,
  crawlerStartSchedule,
  crawlerStopSchedule,
  crawlerResourceArn,
  crawlerImport,
} from './glue/crawler.js';
import {
  triggerMethods,
  triggerWrapMaskedError,
  triggerGetClient,
  triggerGetCreateClient,
  triggerGetStsClient,
  triggerCreate,
  triggerUpdate,
  triggerUnsettledInTransition,
  triggerDelete,
  triggerGetAttribute,
  triggerReadCurrentState,
  triggerResourceArn,
  triggerImport,
} from './glue/trigger.js';
import { makeCallerAccountResolver } from './glue/names.js';
import {
  glueWrapMaskedError,
  glueGetClient,
  glueGetCreateClient,
  glueCreate,
  glueUpdate,
  glueDelete,
  glueReadCurrentState,
  glueGetDriftUnknownPaths,
  glueImport,
} from './glue/dispatch.js';
import {
  securityConfigurationWrapMaskedError,
  securityConfigurationGetClient,
  securityConfigurationGetCreateClient,
  securityConfigurationCreate,
  securityConfigurationUpdate,
  securityConfigurationDelete,
  securityConfigurationGetAttribute,
  securityConfigurationReadCurrentState,
  securityConfigurationImport,
  securityConfigurationMethods,
} from './glue/security-configuration.js';
import {
  jobWrapMaskedError,
  jobGetClient,
  jobGetCreateClient,
  jobGetStsClient,
  jobCreate,
  jobUpdate,
  jobDelete,
  jobGetAttribute,
  jobReadCurrentState,
  jobResourceArn,
  jobImport,
  jobMethods,
} from './glue/job.js';
import {
  connectionWrapMaskedError,
  connectionGetStsClient,
  connectionResourceArn,
  connectionGetClient,
  connectionGetCreateClient,
  connectionCreate,
  connectionUpdate,
  connectionDelete,
  connectionGetAttribute,
  connectionReadCurrentState,
  connectionImport,
  connectionMethods,
} from './glue/connection.js';

// eslint-disable-next-line typescript/no-unsafe-declaration-merging
export interface GlueProvider extends Mixin<
  typeof databaseMethods & typeof tableWriteMethods & typeof tableReadMethods
> {}
// eslint-disable-next-line typescript/no-unsafe-declaration-merging
export interface GlueWorkflowProvider extends Mixin<typeof workflowMethods> {}
// eslint-disable-next-line typescript/no-unsafe-declaration-merging
export interface GlueCrawlerProvider extends Mixin<typeof crawlerMethods> {}
// eslint-disable-next-line typescript/no-unsafe-declaration-merging
export interface GlueTriggerProvider extends Mixin<typeof triggerMethods> {}
// eslint-disable-next-line typescript/no-unsafe-declaration-merging
export interface GlueJobProvider extends Mixin<typeof jobMethods> {}
// eslint-disable-next-line typescript/no-unsafe-declaration-merging
export interface GlueSecurityConfigurationProvider extends Mixin<
  typeof securityConfigurationMethods
> {}
// eslint-disable-next-line typescript/no-unsafe-declaration-merging
export interface GlueConnectionProvider extends Mixin<typeof connectionMethods> {}

export class GlueProvider implements ResourceProvider {
  client: GlueClient | undefined;
  createClient: GlueClient | undefined;
  readonly providerRegion = ambientRegion();
  readonly callerAccountId = makeCallerAccountResolver(this.providerRegion);
  logger: ConsoleLogger = getLogger().child('GlueProvider');

  wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    return glueWrapMaskedError.call(this, mask, error, build);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::Glue::Database', new Set(['DatabaseInput', 'DatabaseName', 'CatalogId'])],
    [
      'AWS::Glue::Table',
      new Set(['DatabaseName', 'TableInput', 'Name', 'CatalogId', 'OpenTableFormatInput']),
    ],
  ]);

  getClient(): GlueClient {
    return glueGetClient.call(this);
  }
  getCreateClient(): GlueClient {
    return glueGetCreateClient.call(this);
  }
  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return glueCreate.call(this, logicalId, resourceType, properties, context);
  }
  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return glueUpdate.call(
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
  ): Promise<void | ResourceDeleteResult> {
    return glueDelete.call(this, logicalId, physicalId, resourceType, properties, context);
  }
  readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return glueReadCurrentState.call(this, physicalId, _logicalId, resourceType, properties);
  }
  getDriftUnknownPaths(resourceType: string, properties?: Record<string, unknown>): string[] {
    return glueGetDriftUnknownPaths.call(this, resourceType, properties);
  }
  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return glueImport.call(this, input);
  }
}

export class GlueWorkflowProvider implements ResourceProvider {
  client: GlueClient | undefined;
  createClient: GlueClient | undefined;
  stsClient: STSClient | undefined;
  cachedAccountId: string | undefined;
  readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('GlueWorkflowProvider');

  wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    return workflowWrapMaskedError.call(this, mask, error, build);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Glue::Workflow',
      new Set(['Name', 'Description', 'DefaultRunProperties', 'MaxConcurrentRuns', 'Tags']),
    ],
  ]);

  /** UpdateWorkflow is a full replace: an omitted field is cleared, as CloudFormation does. */
  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Glue::Workflow',
      new Set(['Name', 'Description', 'DefaultRunProperties', 'MaxConcurrentRuns', 'Tags']),
    ],
  ]);

  getClient(): GlueClient {
    return workflowGetClient.call(this);
  }
  getCreateClient(): GlueClient {
    return workflowGetCreateClient.call(this);
  }
  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return workflowCreate.call(this, logicalId, resourceType, properties, context);
  }
  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return workflowUpdate.call(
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
  ): Promise<void> {
    return workflowDelete.call(this, logicalId, physicalId, resourceType, _properties, context);
  }
  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return workflowGetAttribute.call(this, physicalId, _resourceType, attributeName);
  }
  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return workflowReadCurrentState.call(
      this,
      physicalId,
      _logicalId,
      _resourceType,
      properties,
      context
    );
  }
  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return workflowImport.call(this, input);
  }
}

// CloudFormation does not model DataQualityEncryption: ignore it on read to avoid false drift.

export class GlueSecurityConfigurationProvider implements ResourceProvider {
  client: GlueClient | undefined;
  createClient: GlueClient | undefined;
  readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('GlueSecurityConfigurationProvider');

  wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    return securityConfigurationWrapMaskedError.call(this, mask, error, build);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::Glue::SecurityConfiguration', new Set(['Name', 'EncryptionConfiguration'])],
  ]);

  getClient(): GlueClient {
    return securityConfigurationGetClient.call(this);
  }
  getCreateClient(): GlueClient {
    return securityConfigurationGetCreateClient.call(this);
  }
  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return securityConfigurationCreate.call(this, logicalId, resourceType, properties, context);
  }
  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return securityConfigurationUpdate.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      _properties,
      _previousProperties,
      context
    );
  }
  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return securityConfigurationDelete.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      _properties,
      context
    );
  }
  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return securityConfigurationGetAttribute.call(this, physicalId, _resourceType, attributeName);
  }
  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return securityConfigurationReadCurrentState.call(this, physicalId, _logicalId, _resourceType);
  }
  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return securityConfigurationImport.call(this, input);
  }
}

export class GlueJobProvider implements ResourceProvider {
  client: GlueClient | undefined;
  createClient: GlueClient | undefined;
  stsClient: STSClient | undefined;
  cachedAccountId: string | undefined;
  readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('GlueJobProvider');
  /** Whether a job's last deploy, or its rollback, sent `UpdateJob`. */
  readonly sentUpdateJob = new Map<string, boolean>();

  wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    return jobWrapMaskedError.call(this, mask, error, build);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Glue::Job',
      new Set([
        'Name',
        'Role',
        'Command',
        'Description',
        'MaxCapacity',
        'MaxRetries',
        'Timeout',
        'ExecutionProperty',
        'GlueVersion',
        'NumberOfWorkers',
        'WorkerType',
        'DefaultArguments',
        'NonOverridableArguments',
        'Connections',
        'LogUri',
        'SecurityConfiguration',
        'NotificationProperty',
        'ExecutionClass',
        'JobMode',
        'JobRunQueuingEnabled',
        'MaintenanceWindow',
        'AllocatedCapacity',
        'SourceControlDetails',
        'Tags',
      ]),
    ],
  ]);

  getClient(): GlueClient {
    return jobGetClient.call(this);
  }
  getCreateClient(): GlueClient {
    return jobGetCreateClient.call(this);
  }
  getStsClient(): STSClient {
    return jobGetStsClient.call(this);
  }
  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return jobCreate.call(this, logicalId, resourceType, properties, context);
  }
  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return jobUpdate.call(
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
  ): Promise<void> {
    return jobDelete.call(this, logicalId, physicalId, resourceType, _properties, context);
  }
  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return jobGetAttribute.call(this, physicalId, _resourceType, attributeName);
  }
  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return jobReadCurrentState.call(
      this,
      physicalId,
      _logicalId,
      _resourceType,
      properties,
      context
    );
  }
  resourceArn(physicalId: string): Promise<string> {
    return jobResourceArn.call(this, physicalId);
  }
  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return jobImport.call(this, input);
  }
}

export class GlueCrawlerProvider implements ResourceProvider {
  client: GlueClient | undefined;
  createClient: GlueClient | undefined;
  stsClient: STSClient | undefined;
  cachedAccountId: string | undefined;
  readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('GlueCrawlerProvider');

  wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    return crawlerWrapMaskedError.call(this, mask, error, build);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Glue::Crawler',
      new Set([
        'Name',
        'Role',
        'Targets',
        'DatabaseName',
        'Description',
        'Schedule',
        'Classifiers',
        'TablePrefix',
        'SchemaChangePolicy',
        'RecrawlPolicy',
        'LineageConfiguration',
        'LakeFormationConfiguration',
        'Configuration',
        'CrawlerSecurityConfiguration',
        'Tags',
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Glue::Crawler',
      new Set(['Name', 'Role', 'Targets', 'Tags', ...CRAWLER_LEFT_IN_PLACE_ON_REMOVAL]),
    ],
  ]);

  getClient(): GlueClient {
    return crawlerGetClient.call(this);
  }
  getCreateClient(): GlueClient {
    return crawlerGetCreateClient.call(this);
  }
  getStsClient(): STSClient {
    return crawlerGetStsClient.call(this);
  }
  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return crawlerCreate.call(this, logicalId, resourceType, properties, context);
  }
  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return crawlerUpdate.call(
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
  ): Promise<void> {
    return crawlerDelete.call(this, logicalId, physicalId, resourceType, _properties, context);
  }
  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return crawlerGetAttribute.call(this, physicalId, _resourceType, attributeName);
  }
  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return crawlerReadCurrentState.call(
      this,
      physicalId,
      _logicalId,
      _resourceType,
      properties,
      context
    );
  }
  startSchedule(physicalId: string): Promise<void> {
    return crawlerStartSchedule.call(this, physicalId);
  }
  stopSchedule(physicalId: string): Promise<void> {
    return crawlerStopSchedule.call(this, physicalId);
  }
  resourceArn(physicalId: string): Promise<string> {
    return crawlerResourceArn.call(this, physicalId);
  }
  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return crawlerImport.call(this, input);
  }
}

export class GlueConnectionProvider implements ResourceProvider {
  client: GlueClient | undefined;
  createClient: GlueClient | undefined;
  stsClient: STSClient | undefined;
  readonly providerRegion = ambientRegion();
  readonly callerAccountId = makeCallerAccountResolver(this.providerRegion);
  logger: ConsoleLogger = getLogger().child('GlueConnectionProvider');

  wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    return connectionWrapMaskedError.call(this, mask, error, build);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::Glue::Connection', new Set(['ConnectionInput', 'CatalogId', 'Tags'])],
  ]);

  getStsClient(): STSClient {
    return connectionGetStsClient.call(this);
  }
  resourceArn(name: string, catalogIdValue: unknown): Promise<string> {
    return connectionResourceArn.call(this, name, catalogIdValue);
  }
  getClient(): GlueClient {
    return connectionGetClient.call(this);
  }
  getCreateClient(): GlueClient {
    return connectionGetCreateClient.call(this);
  }
  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return connectionCreate.call(this, logicalId, resourceType, properties, context);
  }
  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return connectionUpdate.call(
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
  ): Promise<void | ResourceDeleteResult> {
    return connectionDelete.call(this, logicalId, physicalId, resourceType, properties, context);
  }
  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return connectionGetAttribute.call(this, physicalId, _resourceType, attributeName);
  }
  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return connectionReadCurrentState.call(
      this,
      physicalId,
      _logicalId,
      _resourceType,
      properties,
      context
    );
  }
  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return connectionImport.call(this, input);
  }
}

/** UpdateTrigger requires a DEACTIVATED trigger. */
export class GlueTriggerProvider implements ResourceProvider {
  client: GlueClient | undefined;
  createClient: GlueClient | undefined;
  stsClient: STSClient | undefined;
  cachedAccountId: string | undefined;
  readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('GlueTriggerProvider');

  wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    return triggerWrapMaskedError.call(this, mask, error, build);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Glue::Trigger',
      new Set([
        'Name',
        'Type',
        'Schedule',
        'Actions',
        'Predicate',
        'Description',
        'StartOnCreation',
        'EventBatchingCondition',
        'WorkflowName',
        'Tags',
      ]),
    ],
  ]);

  /**
   * UpdateTrigger replaces the whole TriggerUpdate: an omitted field is cleared, as CloudFormation
   * does.
   */
  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Glue::Trigger',
      new Set([
        'Name',
        'Type',
        'WorkflowName',
        'Description',
        'Schedule',
        'Actions',
        'Predicate',
        'EventBatchingCondition',
        'StartOnCreation',
        'Tags',
      ]),
    ],
  ]);

  getClient(): GlueClient {
    return triggerGetClient.call(this);
  }
  getCreateClient(): GlueClient {
    return triggerGetCreateClient.call(this);
  }
  getStsClient(): STSClient {
    return triggerGetStsClient.call(this);
  }
  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return triggerCreate.call(this, logicalId, resourceType, properties, context);
  }
  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return triggerUpdate.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }
  unsettledInTransition(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    names: ReadonlySet<string>
  ): Promise<ReadonlySet<string>> {
    return triggerUnsettledInTransition.call(this, physicalId, _logicalId, _resourceType, names);
  }
  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return triggerDelete.call(this, logicalId, physicalId, resourceType, _properties, context);
  }
  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return triggerGetAttribute.call(this, physicalId, _resourceType, attributeName);
  }
  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return triggerReadCurrentState.call(
      this,
      physicalId,
      _logicalId,
      _resourceType,
      properties,
      context
    );
  }
  resourceArn(physicalId: string): Promise<string> {
    return triggerResourceArn.call(this, physicalId);
  }
  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return triggerImport.call(this, input);
  }
}

installMethods(GlueProvider, databaseMethods, tableWriteMethods, tableReadMethods);
installMethods(GlueWorkflowProvider, workflowMethods);
installMethods(GlueCrawlerProvider, crawlerMethods);
installMethods(GlueTriggerProvider, triggerMethods);
installMethods(GlueJobProvider, jobMethods);
installMethods(GlueSecurityConfigurationProvider, securityConfigurationMethods);
installMethods(GlueConnectionProvider, connectionMethods);
