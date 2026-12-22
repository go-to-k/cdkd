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
import { readCurrentState, importImpl, readResourceAbsence } from './codebuild/read-state.js';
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

/** go-to-k/cdkd#8510: see {@link CodeBuildProvider.getDriftLateReadPaths}. */
const LATE_READ_PATHS: readonly string[] = ['Source.Auth', 'Environment.RegistryCredential'];

/**
 * SDK Provider for AWS CodeBuild resources
 *
 * Supports:
 * - AWS::CodeBuild::Project
 *
 * CodeBuild CreateProject/UpdateProject are synchronous - the CC API adds
 * unnecessary polling overhead for operations that complete immediately.
 */
export class CodeBuildProvider implements ResourceProvider {
  private client: CodeBuildClient | undefined;
  private createClient: CodeBuildClient | undefined;
  private readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('CodeBuildProvider');
  /** Re-read schedule of the post-write baseline capture; tests set it to zeros. */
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
        // go-to-k/cdkd#2762: through `UpdateProjectVisibility`, see
        // `applyVisibility`.
        'Visibility',
        'ResourceAccessRole',
        // go-to-k/cdkd#5627: through the webhook calls, see `readTriggers`.
        'Triggers',
      ]),
    ],
  ]);

  getClient(): CodeBuildClient {
    if (!this.client) {
      // Built together with the create client, so both capture the identity
      // active at this ONE call (issue #4639).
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
   * The client `CreateProject` goes through: SDK retries on, except a 5xx
   * (`withoutServerErrorRetries`, issue #4639). Separate so every other call
   * keeps the full SDK retry.
   *
   * `CreateProject` carries no idempotency token and a project name is unique
   * per account and region, so the SDK's own replay of a 5xx whose request had
   * succeeded collides with the project the first send made, and that
   * `ResourceAlreadyExistsException` surfaced from the engine's FIRST attempt
   * as a name somebody else holds. Refused here, the 5xx reaches the deploy
   * engine's retry, which marks the create as possibly replayed (`withRetry`,
   * #3978). Nothing is adopted on that collision: a name is not attribution
   * (`docs/provider-rules.md`, "Adopt only on EXACT attribution").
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

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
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
   * The failure wrap the create, update and delete catches throw.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDenied` names the caller's
   * assumed-role ARN. AWS's own text goes to `debug` through `mask`, and the
   * wrap is stamped `markRedactedCause`, so the retry classifiers read the
   * withheld text on the `cause` chain. An "already exists" is restated
   * ({@link relayedNameCollision}) so a create-first replacement still
   * recognises the collision. A non-`Error` throw is withheld the same way,
   * unstamped: it has no chain.
   *
   * A cdkd-authored or transport error keeps its text, masked, stamped exactly
   * when the mask changed it (`wrapMaskedAwsError`, issue #4244). The delete
   * tests its typed not-found before it wraps.
   *
   * `build` must thread `error` as `cause`, and runs twice, so it must stay a
   * side-effect-free constructor call. `retryConnectionRace` opts in to
   * {@link relayedConnectionRace}: the paths where running the operation again
   * is safe and the service role is in play.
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
    // Arn is stored in attributes during create
    return Promise.resolve(attributeName);
  }

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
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

  /** go-to-k/cdkd#7977: whether the journaled orphan `physicalId` is gone from AWS. */
  readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    return readResourceAbsence.call(this, physicalId, resourceType, context);
  }

  /** go-to-k/cdkd#6659: an absent `LogsConfig.S3Logs.EncryptionDisabled` is `false`. */
  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    template?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return Promise.resolve(canonicalizeDriftPair(resourceType, baseline, aws, template));
  }

  /** go-to-k/cdkd#8510: `Triggers` defaults and an OAuth `Resource`, see `codebuild/drift.ts`. */
  canonicalizeDriftProperties(
    resourceType: string,
    side: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeDriftProperties(resourceType, side);
  }

  /**
   * go-to-k/cdkd#8510: blocks the read returns since then. A baseline captured
   * before compares each with the live one (`late-read-paths.ts`); a
   * secondary source's `Auth`, in a list, is completed in `canonicalizeDriftPair`.
   */
  getDriftLateReadPaths(_resourceType: string): readonly string[] {
    return LATE_READ_PATHS;
  }

  /** go-to-k/cdkd#8510: approver roles are a set; AWS lists them as sent. */
  getDriftUnorderedPaths(_resourceType: string): string[] {
    return ['Triggers.PullRequestBuildPolicy.ApproverRoles'];
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }
}
