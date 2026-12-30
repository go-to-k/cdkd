import type { ReadCurrentStateContext } from '../../types/resource.js';
import {
  CodeCommitClient,
  GetRepositoryCommand,
  GetRepositoryTriggersCommand,
  RepositoryDoesNotExistException,
  type RepositoryMetadata,
  type RepositoryTrigger,
} from '@aws-sdk/client-codecommit';
import { S3Client } from '@aws-sdk/client-s3';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import type { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import type {
  IndeterminateGuard,
  ResourceDeleteResult,
  ResourceProvider,
  CreateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  UpdateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { definedAttributes } from '../attribute-map.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { isAuxiliaryFailure } from '../auxiliary-failure.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import { s3ClientDefaults } from '../../utils/s3-client-defaults.js';
import {
  create,
  createPreflight,
  seedInitialCommit,
  bestEffortDelete,
} from './codecommit-repository/create.js';
import {
  update,
  readDesiredLists,
  assertRecordedHolder,
  wrapHolderReadError,
  readLiveTriggers,
  verifyRenamedRepository,
  wrapNotThisRepositoryError,
} from './codecommit-repository/update.js';
import {
  deleteImpl,
  confirmDeleteTarget,
  proceedUnconfirmed,
} from './codecommit-repository/delete.js';
import {
  readCurrentState,
  importImpl,
  readResourceAbsence,
  recreatedCopyIdentity,
} from './codecommit-repository/read-state.js';
import { canonicalizeTriggers } from './codecommit-repository/shared.js';
import type { CfnCode, RepoListKind } from './codecommit-repository/shared.js';
import { rethrowIfThrottled } from '../../deployment/guard-read-retry.js';

export { RECORDED_IDENTITY_DELETE_GUARD } from './codecommit-repository/shared.js';

const REPOSITORY_KEYS: readonly string[] = [
  'KmsKeyId',
  'RepositoryDescription',
  'RepositoryName',
  'Tags',
];

/**
 * Physical id is the repository NAME; CloudFormation's `Ref` is the repository ID, kept in
 * attributes.
 */
export class CodeCommitRepositoryProvider implements ResourceProvider {
  private client?: CodeCommitClient;
  private createClient?: CodeCommitClient;
  private s3Client?: S3Client;
  private readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('CodeCommitRepositoryProvider');
  /**
   * The engine's retry re-invokes `update()` on this same instance, so this map survives to the
   * retry.
   */
  readonly renamesStarted = new Map<string, string>();

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::CodeCommit::Repository',
      new Set<string>([
        'RepositoryName',
        'RepositoryDescription',
        'KmsKeyId',
        'Tags',
        'Code',
        'Triggers',
      ]),
    ],
  ]);

  getClient(): CodeCommitClient {
    if (!this.client) {
      this.client = new CodeCommitClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.client;
  }

  /**
   * No 5xx SDK retry: replaying a create or seed commit that succeeded fails misleadingly; the
   * engine's retry handles it.
   */
  getCreateClient(): CodeCommitClient {
    if (!this.createClient) {
      this.createClient = withoutServerErrorRetries(
        new CodeCommitClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.createClient;
  }

  getS3Client(): S3Client {
    if (!this.s3Client) {
      this.s3Client = new S3Client({
        ...ambientClientDefaults(),
        ...s3ClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.s3Client;
  }

  toAttributes(metadata: RepositoryMetadata | undefined): Record<string, unknown> {
    return definedAttributes({
      Arn: metadata?.Arn,
      CloneUrlHttp: metadata?.cloneUrlHttp,
      CloneUrlSsh: metadata?.cloneUrlSsh,
      Name: metadata?.repositoryName,
      KmsKeyId: metadata?.kmsKeyId,
      RepositoryId: metadata?.repositoryId,
    });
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

  readDesiredLists(
    logicalId: string,
    resourceType: string,
    values: Record<RepoListKind, unknown>,
    physicalId: string | undefined
  ): Record<RepoListKind, Record<string, unknown>[]> {
    return readDesiredLists.call(this, logicalId, resourceType, values, physicalId);
  }

  assertRecordedHolder(
    logicalId: string,
    resourceType: string,
    physicalId: string,
    recordedId: string,
    mask: MaskerFn
  ): Promise<void> {
    return assertRecordedHolder.call(this, logicalId, resourceType, physicalId, recordedId, mask);
  }

  /**
   * Thrown messages are persisted; AWS text can name the caller's ARN, so withhold it. `build`
   * runs twice: no side effects, and pass `error` as `cause`.
   */
  wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
    const wrapped = build(`${mask(failure.summary)}${relay}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  wrapHolderReadError(
    logicalId: string,
    resourceType: string,
    physicalId: string,
    error: unknown,
    mask: MaskerFn
  ): ProvisioningError {
    return wrapHolderReadError.call(this, logicalId, resourceType, physicalId, error, mask);
  }

  readLiveTriggers(
    logicalId: string,
    repositoryName: string,
    renamedTo: string | undefined,
    recordedId: string | undefined,
    resourceType: string
  ): Promise<RepositoryTrigger[]> {
    return readLiveTriggers.call(
      this,
      logicalId,
      repositoryName,
      renamedTo,
      recordedId,
      resourceType
    );
  }

  verifyRenamedRepository(
    logicalId: string,
    resourceType: string,
    oldName: string,
    newName: string,
    recordedId: string | undefined
  ): Promise<void> {
    return verifyRenamedRepository.call(
      this,
      logicalId,
      resourceType,
      oldName,
      newName,
      recordedId
    );
  }

  wrapNotThisRepositoryError(
    logicalId: string,
    resourceType: string,
    physicalId: string,
    which: 'recorded-name' | 'desired-name'
  ): ProvisioningError {
    return wrapNotThisRepositoryError.call(this, logicalId, resourceType, physicalId, which);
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

  confirmDeleteTarget(
    logicalId: string,
    resourceType: string,
    physicalId: string,
    recordedId: string,
    mask: MaskerFn,
    context?: DeleteContext
  ): Promise<IndeterminateGuard | undefined> {
    return confirmDeleteTarget.call(
      this,
      logicalId,
      resourceType,
      physicalId,
      recordedId,
      mask,
      context
    );
  }

  proceedUnconfirmed(logicalId: string, reason: string): IndeterminateGuard {
    return proceedUnconfirmed.call(this, logicalId, reason);
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    switch (attributeName) {
      case 'Name':
        return physicalId;
      case 'Arn':
      case 'CloneUrlHttp':
      case 'CloneUrlSsh':
      case 'KmsKeyId': {
        const metadata = await this.getRepositoryMetadata(physicalId);
        return this.toAttributes(metadata)[attributeName];
      }
      default:
        return undefined;
    }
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

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::CodeCommit::Repository' ? REPOSITORY_KEYS : [];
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

  getDriftUnknownPaths(_resourceType: string): string[] {
    return ['Code'];
  }

  canonicalizeDriftProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeTriggers(properties);
  }

  canonicalizeDriftPair(
    _resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties: Record<string, unknown> = {}
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    const inAws = Object.hasOwn(aws, 'Triggers');
    const inBaseline = Object.hasOwn(baseline, 'Triggers');
    if (!inAws && inBaseline) {
      return Promise.resolve({ baseline, aws: { ...aws, Triggers: baseline['Triggers'] } });
    }
    if (inAws && !inBaseline && Array.isArray(properties['Triggers'])) {
      const declared = canonicalizeTriggers({ Triggers: properties['Triggers'] })['Triggers'];
      return Promise.resolve({ baseline: { ...baseline, Triggers: declared }, aws });
    }
    return Promise.resolve({ baseline, aws });
  }

  /**
   * A failed read keeps `Triggers` unsettled: `--accept` and `--revert` clear every name not
   * returned.
   */
  async unsettledInTransition(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    names: ReadonlySet<string>
  ): Promise<ReadonlySet<string>> {
    if (!names.has('Triggers')) return new Set();
    try {
      await this.getClient().send(new GetRepositoryTriggersCommand({ repositoryName: physicalId }));
      return new Set();
    } catch (err) {
      rethrowIfThrottled(err);
      if (err instanceof RepositoryDoesNotExistException) return new Set();
      return new Set(['Triggers']);
    }
  }

  /**
   * Fail on an unread unsettled `Triggers`: a missing key reads as "AWS holds none" and leaves the
   * live triggers behind.
   */
  async readUnsettled(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const live = await this.readCurrentState(physicalId, logicalId, resourceType);
    if (
      names.has('Triggers') &&
      live !== undefined &&
      live !== RESOURCE_NOT_FOUND &&
      !Object.hasOwn(live, 'Triggers')
    ) {
      throw new Error(`the Triggers of CodeCommit repository ${logicalId} could not be read`);
    }
    return live;
  }

  canonicalizeUnsettledProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeTriggers(properties);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  seedInitialCommit(repositoryName: string, code: CfnCode): Promise<void> {
    return seedInitialCommit.call(this, repositoryName, code);
  }

  bestEffortDelete(repositoryName: string, mask: MaskerFn): Promise<boolean> {
    return bestEffortDelete.call(this, repositoryName, mask);
  }

  async getRepositoryMetadata(repositoryName: string): Promise<RepositoryMetadata | undefined> {
    const resp = await this.getClient().send(new GetRepositoryCommand({ repositoryName }));
    return resp.repositoryMetadata;
  }
}
