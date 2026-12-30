import {
  CodeBuildClient,
  type CreateProjectCommandInput,
  type ProjectSource,
} from '@aws-sdk/client-codebuild';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import type { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  CreateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ReadCurrentStateContext,
} from '../../types/resource.js';
import { OWN_WRITE_REREAD_DELAYS_MS } from '../settle-after-own-write.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import {
  relayedConnectionRace,
  type TriggersRead,
  type VisibilityRead,
} from './codebuild/shared.js';
import { mapSource, mapArtifacts, mapProperties } from './codebuild/map-properties.js';
import {
  create,
  createPreflight,
  createWebhook,
  createWebhookOnNewProject,
} from './codebuild/create.js';
import { reconcileWebhook, applyVisibility, update } from './codebuild/update.js';
import { deleteImpl } from './codebuild/delete.js';
import {
  readCurrentState,
  importImpl,
  readResourceAbsence,
  recreatedCopyIdentity,
} from './codebuild/read-state.js';
import { canonicalizeDriftPair, canonicalizeDriftProperties } from './codebuild/drift.js';
import { deadlineSleep } from '../../deployment/resource-deadline.js';

const PROJECT_READBACK_KEYS = [
  'Artifacts',
  'AutoRetryLimit',
  'BadgeEnabled',
  'BuildBatchConfig',
  'Cache',
  'ConcurrentBuildLimit',
  'Description',
  'EncryptionKey',
  'Environment',
  'FileSystemLocations',
  'LogsConfig',
  'Name',
  'QueuedTimeoutInMinutes',
  'ResourceAccessRole',
  'SecondaryArtifacts',
  'SecondarySourceVersions',
  'SecondarySources',
  'ServiceRole',
  'Source',
  'SourceVersion',
  'Tags',
  'TimeoutInMinutes',
  'Visibility',
  'VpcConfig',
] as const;

const LATE_READ_PATHS: readonly string[] = ['Source.Auth', 'Environment.RegistryCredential'];

export class CodeBuildProvider implements ResourceProvider {
  private client: CodeBuildClient | undefined;
  private createClient: CodeBuildClient | undefined;
  private readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('CodeBuildProvider');
  ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::CodeBuild::Project',
      new Set([
        'Name',
        'Source',
        'Environment',
        'ServiceRole',
        'Artifacts',
        'Tags',
        'Description',
        'TimeoutInMinutes',
        'QueuedTimeoutInMinutes',
        'EncryptionKey',
        'Cache',
        'VpcConfig',
        'LogsConfig',
        'ConcurrentBuildLimit',
        'SecondaryArtifacts',
        'SecondarySources',
        'SecondarySourceVersions',
        'FileSystemLocations',
        'BuildBatchConfig',
        'BadgeEnabled',
        'SourceVersion',
        'AutoRetryLimit',
        'Visibility',
        'ResourceAccessRole',
        'Triggers',
      ]),
    ],
  ]);

  getClient(): CodeBuildClient {
    if (!this.client) {
      // Built together with the create client so both capture the same identity.
      this.client = new CodeBuildClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
      this.createClient = withoutServerErrorRetries(
        new CodeBuildClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.client;
  }

  /**
   * No SDK retry on 5xx: CreateProject has no idempotency token, so a replay collides with the
   * project the first send made.
   */
  getCreateClient(): CodeBuildClient {
    this.getClient();
    return this.createClient as CodeBuildClient;
  }

  mapSource(source: Record<string, unknown> | undefined, containerPath: string): ProjectSource {
    return mapSource.call(this, source, containerPath);
  }

  mapArtifacts(
    artifacts: Record<string, unknown> | undefined,
    containerPath: string
  ): ReturnType<typeof mapArtifacts> {
    return mapArtifacts.call(this, artifacts, containerPath);
  }

  mapProperties(
    undeclaredName: () => string,
    properties: Record<string, unknown>
  ): CreateProjectCommandInput {
    return mapProperties.call(this, undeclaredName, properties);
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

  createWebhook(
    projectName: string,
    read: Extract<TriggersRead, { kind: 'enabled' }>
  ): Promise<void> {
    return createWebhook.call(this, projectName, read);
  }

  createWebhookOnNewProject(
    projectName: string,
    read: Extract<TriggersRead, { kind: 'enabled' }>
  ): Promise<void> {
    return createWebhookOnNewProject.call(this, projectName, read);
  }

  sleep(ms: number): Promise<void> {
    return deadlineSleep(ms);
  }

  reconcileWebhook(projectName: string, read: TriggersRead, liveWebhook: boolean): Promise<void> {
    return reconcileWebhook.call(this, projectName, read, liveWebhook);
  }

  applyVisibility(
    projectArn: string,
    read: Extract<VisibilityRead, { kind: 'usable' }>
  ): Promise<void> {
    return applyVisibility.call(this, projectArn, read);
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

  /**
   * `build` runs twice: keep it side-effect-free, with `error` as `cause`. retryConnectionRace
   * only where re-running is safe.
   */
  wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError,
    retryConnectionRace: boolean
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const wrapped = build(
      `${mask(failure.summary)}${relayedNameCollision(failure.detail)}` +
        (retryConnectionRace ? relayedConnectionRace(error, failure.detail) : '')
    );
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, _properties, context);
  }

  getAttribute(
    _physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    return Promise.resolve(attributeName);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return PROJECT_READBACK_KEYS;
  }

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, _resourceType, properties, context);
  }

  readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    return readResourceAbsence.call(this, physicalId, resourceType, context);
  }

  recreatedCopyIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string; signal?: AbortSignal }
  ): Promise<string | ResourceNotFound | undefined> {
    return recreatedCopyIdentity.call(this, physicalId, resourceType, context);
  }

  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    template?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return Promise.resolve(canonicalizeDriftPair(resourceType, baseline, aws, template));
  }

  canonicalizeDriftProperties(
    resourceType: string,
    side: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeDriftProperties(resourceType, side);
  }

  getDriftLateReadPaths(_resourceType: string): readonly string[] {
    return LATE_READ_PATHS;
  }

  getDriftUnorderedPaths(_resourceType: string): string[] {
    return ['Triggers.PullRequestBuildPolicy.ApproverRoles'];
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}
