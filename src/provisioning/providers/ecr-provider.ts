import {
  ECRClient,
  CreateRepositoryCommand,
  DeleteLifecyclePolicyCommand,
  DeleteRepositoryCommand,
  DeleteRepositoryPolicyCommand,
  DescribeRepositoriesCommand,
  PutLifecyclePolicyCommand,
  SetRepositoryPolicyCommand,
  PutImageScanningConfigurationCommand,
  PutImageTagMutabilityCommand,
  TagResourceCommand,
  UntagResourceCommand,
  LifecyclePolicyNotFoundException,
  RepositoryNotEmptyException,
  RepositoryNotFoundException,
  type ImageScanningConfiguration,
  type EncryptionConfiguration,
  type ImageTagMutability,
  type ImageTagMutabilityExclusionFilter,
  type Tag,
} from '@aws-sdk/client-ecr';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { identityTimestamp } from '../../deployment/recorded-identity-attributes.js';
import {
  assertRecordedIdentity,
  recordedIdentityId,
  RecordedIdentityError,
} from '../recorded-identity.js';
import { deniedIdentityReadRefusal } from '../identity-read-denied.js';
import { generatedNameFor } from '../resource-name.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import {
  ECR_AUTO_DELETE_IMAGES_TAG,
  hasCdkAutoDeleteTag,
  isTruthyCfnBoolean,
} from '../data-delete-intent.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import {
  planTagDiff,
  tagPlanWarning,
  refuseMalformedDesiredTags,
  type CfnTagEntry,
} from '../tag-list.js';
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
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { definedAttributes } from '../attribute-map.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import {
  isAuxiliaryFailure,
  markAuxiliaryFailure,
  markCreatedBeforeFailure,
} from '../auxiliary-failure.js';
import { reportCreatedResource } from '../created-resource-sink.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { markNotGone } from '../not-gone.js';
import {
  createMaskedRetryLogger,
  maskerOrIdentity,
  type MaskerFn,
} from '../masked-retry-logger.js';
import { withResourcePolicyPrincipalRetry } from '../../deployment/retry.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { declaredMemberDocument, OWN_WRITE_REREAD_DELAYS_MS } from '../settle-after-own-write.js';
import { getDriftReadbackKeys, readCurrentState } from './ecr/read-state.js';
import { restoredScanningConfiguration, restoredTagMutability } from './ecr/removal-restore.js';

export class ECRProvider implements ResourceProvider {
  private client?: ECRClient;
  private createClient?: ECRClient;
  private readonly providerRegion = ambientRegion();
  readonly logger: ConsoleLogger = getLogger().child('ECRProvider');
  ownWriteRereadDelaysMs: readonly number[] = OWN_WRITE_REREAD_DELAYS_MS;
  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::ECR::Repository',
      new Set([
        'RepositoryName',
        'ImageScanningConfiguration',
        'ImageTagMutability',
        'EncryptionConfiguration',
        'LifecyclePolicy',
        'RepositoryPolicyText',
        'Tags',
        'EmptyOnDelete',
        'ImageTagMutabilityExclusionFilters',
      ]),
    ],
  ]);

  getClient(): ECRClient {
    if (!this.client) {
      this.client = new ECRClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.client;
  }

  /**
   * SDK must not replay a 5xx on CreateRepository: a completed request's replay fails
   * AlreadyExists inside one send, hiding that this create made it.
   */
  private getCreateClient(): ECRClient {
    if (!this.createClient) {
      this.createClient = withoutServerErrorRetries(
        new ECRClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.createClient;
  }

  /** SDK ignores CFn-cased `ScanOnPush` and silently defaults scanOnPush to false. */
  private toSdkScanningConfig(
    cfn: Record<string, unknown> | undefined
  ): ImageScanningConfiguration | undefined {
    if (!cfn) return undefined;
    return { scanOnPush: Boolean(cfn['ScanOnPush']) };
  }

  private toSdkEncryptionConfig(
    cfn: Record<string, unknown> | undefined
  ): EncryptionConfiguration | undefined {
    if (!cfn) return undefined;
    const encryptionType = cfn['EncryptionType'] as string | undefined;
    if (!encryptionType) return undefined;
    const out: EncryptionConfiguration = {
      encryptionType: encryptionType as EncryptionConfiguration['encryptionType'],
    };
    if (encryptionType === 'KMS' && cfn['KmsKey']) {
      out.kmsKey = cfn['KmsKey'] as string;
    }
    return out;
  }

  private toSdkTagMutabilityExclusionFilters(
    cfn: unknown
  ): ImageTagMutabilityExclusionFilter[] | undefined {
    if (!Array.isArray(cfn) || cfn.length === 0) return undefined;
    return cfn.map((entry) => {
      const e = (entry ?? {}) as Record<string, unknown>;
      return {
        filterType: e['ImageTagMutabilityExclusionFilterType'] as
          | ImageTagMutabilityExclusionFilter['filterType']
          | undefined,
        filter: e['ImageTagMutabilityExclusionFilterValue'] as string | undefined,
      };
    });
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): { desiredTags: CfnTagEntry[] } {
    const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
    return { desiredTags };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating ECR Repository ${logicalId}`);
    const { desiredTags } = this.createPreflight(logicalId, resourceType, properties, context);

    const repositoryName =
      (properties['RepositoryName'] as string | undefined) ||
      generatedNameFor('AWS::ECR::Repository', logicalId);

    let repositoryCreated = false;
    let createdAt: string | undefined;
    try {
      const tags: Tag[] | undefined =
        properties['Tags'] !== undefined && properties['Tags'] !== null ? desiredTags : undefined;

      const scanningConfig = this.toSdkScanningConfig(
        properties['ImageScanningConfiguration'] as Record<string, unknown> | undefined
      );
      const encryptionConfig = this.toSdkEncryptionConfig(
        properties['EncryptionConfiguration'] as Record<string, unknown> | undefined
      );
      const exclusionFilters = this.toSdkTagMutabilityExclusionFilters(
        properties['ImageTagMutabilityExclusionFilters']
      );

      const response = await this.getCreateClient().send(
        new CreateRepositoryCommand({
          repositoryName,
          ...(scanningConfig ? { imageScanningConfiguration: scanningConfig } : {}),
          ...(properties['ImageTagMutability']
            ? {
                imageTagMutability: properties['ImageTagMutability'] as ImageTagMutability,
              }
            : {}),
          ...(exclusionFilters ? { imageTagMutabilityExclusionFilters: exclusionFilters } : {}),
          ...(encryptionConfig ? { encryptionConfiguration: encryptionConfig } : {}),
          ...(tags ? { tags } : {}),
        })
      );

      repositoryCreated = true;
      const repo = response.repository;
      // createdAt from the create answer equals what DescribeRepositories reads; the delete
      // identity check compares them.
      createdAt = identityTimestamp(repo?.createdAt);
      reportCreatedResource(logicalId, resourceType, repositoryName, createdAt);
      if (!repo?.repositoryName) {
        throw new Error('CreateRepository did not return repository name');
      }

      const lifecyclePolicy = properties['LifecyclePolicy'] as
        | { LifecyclePolicyText?: string }
        | undefined;
      if (lifecyclePolicy?.LifecyclePolicyText) {
        await this.getClient().send(
          new PutLifecyclePolicyCommand({
            repositoryName: repo.repositoryName,
            lifecyclePolicyText: lifecyclePolicy.LifecyclePolicyText,
          })
        );
        this.logger.debug(`Applied lifecycle policy to ${repo.repositoryName}`);
      }

      const repositoryPolicyText = properties['RepositoryPolicyText'];
      if (repositoryPolicyText) {
        const policyText =
          typeof repositoryPolicyText === 'string'
            ? repositoryPolicyText
            : JSON.stringify(repositoryPolicyText);
        // ECR rejects a not-yet-propagated IAM principal; retry here, since replaying all of
        // create() would collide with the repository just made.
        const createdName = repo.repositoryName;
        const watch = startInterruptWatch(`ECR Repository ${logicalId} policy`);
        try {
          await withResourcePolicyPrincipalRetry(
            () =>
              this.getClient().send(
                new SetRepositoryPolicyCommand({
                  repositoryName: createdName,
                  policyText,
                })
              ),
            logicalId,
            {
              logger: createMaskedRetryLogger(this.logger, context?.maskSecrets),
              isInterrupted: watch.isInterrupted,
              onInterrupted: watch.onInterrupted,
            }
          );
        } finally {
          watch.dispose();
        }
        this.logger.debug(`Applied repository policy to ${repo.repositoryName}`);
      }

      this.logger.debug(`Successfully created ECR Repository ${logicalId}: ${repo.repositoryName}`);

      return {
        physicalId: repo.repositoryName,
        attributes: definedAttributes({
          Arn: repo.repositoryArn,
          RepositoryUri: repo.repositoryUri,
          CreatedAt: createdAt,
        }),
      };
    } catch (error) {
      if (repositoryCreated) markAuxiliaryFailure(error, logicalId);
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create ECR Repository ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            repositoryName,
            cause
          )
      );
      if (repositoryCreated)
        markCreatedBeforeFailure(thrown, logicalId, resourceType, repositoryName, createdAt);
      throw thrown;
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating ECR Repository ${logicalId} (${physicalId})`);
    assertRegionMatch(
      context?.expectedRegion ? await this.getClient().config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);

    try {
      // CloudFormation keeps live scanning config / tag mutability when removed from the template;
      // only a rollback replay restores them, from observedProperties.
      const replaying = context?.replayingState === true;
      const warn = (message: string): void => this.logger.warn(message);

      const newScanConfig = properties['ImageScanningConfiguration'] as
        | Record<string, unknown>
        | undefined;
      const oldScanConfig = previousProperties['ImageScanningConfiguration'] as
        | Record<string, unknown>
        | undefined;
      if (JSON.stringify(newScanConfig) !== JSON.stringify(oldScanConfig)) {
        const scanTarget =
          newScanConfig != null
            ? (this.toSdkScanningConfig(newScanConfig) ?? { scanOnPush: false })
            : replaying
              ? restoredScanningConfiguration(context?.restoredObservedProperties, warn, physicalId)
              : undefined;
        if (scanTarget !== undefined) {
          await this.getClient().send(
            new PutImageScanningConfigurationCommand({
              repositoryName: physicalId,
              imageScanningConfiguration: scanTarget,
            })
          );
          this.logger.debug(`Updated image scanning configuration for ${physicalId}`);
        }
      }

      // Filters-only edits must also fire this call. No call when ImageTagMutability is absent
      // (CloudFormation parity), even if filters changed.
      const newMutability = properties['ImageTagMutability'] as ImageTagMutability | undefined;
      const oldMutability = previousProperties['ImageTagMutability'] as
        | ImageTagMutability
        | undefined;
      const newExclusionFilters = this.toSdkTagMutabilityExclusionFilters(
        properties['ImageTagMutabilityExclusionFilters']
      );
      const oldExclusionFilters = this.toSdkTagMutabilityExclusionFilters(
        previousProperties['ImageTagMutabilityExclusionFilters']
      );
      const mutabilityTarget =
        newMutability != null
          ? newMutability !== oldMutability ||
            JSON.stringify(newExclusionFilters) !== JSON.stringify(oldExclusionFilters)
            ? {
                imageTagMutability: newMutability,
                ...(newExclusionFilters
                  ? { imageTagMutabilityExclusionFilters: newExclusionFilters }
                  : {}),
              }
            : undefined
          : replaying && oldMutability != null
            ? restoredTagMutability(context?.restoredObservedProperties, warn, physicalId)
            : undefined;
      if (mutabilityTarget !== undefined) {
        await this.getClient().send(
          new PutImageTagMutabilityCommand({ repositoryName: physicalId, ...mutabilityTarget })
        );
        this.logger.debug(`Updated image tag mutability for ${physicalId}`);
      }

      const newLifecycle = properties['LifecyclePolicy'] as
        | { LifecyclePolicyText?: string }
        | undefined;
      const oldLifecycle = previousProperties['LifecyclePolicy'] as
        | { LifecyclePolicyText?: string }
        | undefined;
      if (JSON.stringify(newLifecycle) !== JSON.stringify(oldLifecycle)) {
        if (newLifecycle?.LifecyclePolicyText) {
          await this.getClient().send(
            new PutLifecyclePolicyCommand({
              repositoryName: physicalId,
              lifecyclePolicyText: newLifecycle.LifecyclePolicyText,
            })
          );
          this.logger.debug(`Updated lifecycle policy for ${physicalId}`);
        } else if (oldLifecycle?.LifecyclePolicyText) {
          try {
            await this.getClient().send(
              new DeleteLifecyclePolicyCommand({ repositoryName: physicalId })
            );
            this.logger.debug(`Deleted lifecycle policy for ${physicalId}`);
          } catch (err) {
            if (!(err instanceof LifecyclePolicyNotFoundException)) throw err;
          }
        }
      }

      const newPolicy = properties['RepositoryPolicyText'];
      const oldPolicy = previousProperties['RepositoryPolicyText'];
      if (JSON.stringify(newPolicy) !== JSON.stringify(oldPolicy)) {
        if (newPolicy !== undefined && newPolicy !== null && newPolicy !== '') {
          const policyText = typeof newPolicy === 'string' ? newPolicy : JSON.stringify(newPolicy);
          await this.getClient().send(
            new SetRepositoryPolicyCommand({
              repositoryName: physicalId,
              policyText,
            })
          );
          this.logger.debug(`Updated repository policy for ${physicalId}`);
        } else if (oldPolicy !== undefined && oldPolicy !== null && oldPolicy !== '') {
          try {
            await this.getClient().send(
              new DeleteRepositoryPolicyCommand({ repositoryName: physicalId })
            );
            this.logger.debug(`Deleted repository policy for ${physicalId}`);
          } catch (err) {
            const code =
              (err as { name?: string } | undefined)?.name ??
              (err as { __type?: string } | undefined)?.__type ??
              '';
            if (!code.includes('RepositoryPolicyNotFound')) throw err;
          }
        }
      }

      const plan = planTagDiff(previousProperties['Tags'], properties['Tags']);
      const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
      if (tagWarning !== undefined) {
        this.logger.warn(tagWarning);
      }
      if (plan.set.size > 0 || plan.remove.length > 0) {
        const describeResponse = await this.getClient().send(
          new DescribeRepositoriesCommand({ repositoryNames: [physicalId] })
        );
        const repoArn = describeResponse.repositories?.[0]?.repositoryArn;
        if (repoArn) {
          const removedKeys = plan.remove;
          if (removedKeys.length > 0) {
            await this.getClient().send(
              new UntagResourceCommand({
                resourceArn: repoArn,
                tagKeys: removedKeys,
              })
            );
          }
          if (plan.set.size > 0) {
            await this.getClient().send(
              new TagResourceCommand({
                resourceArn: repoArn,
                tags: [...plan.set].map(([Key, Value]) => ({ Key, Value })),
              })
            );
          }
          this.logger.debug(`Updated tags for ${physicalId}`);
        }
      }

      const response = await this.getClient().send(
        new DescribeRepositoriesCommand({ repositoryNames: [physicalId] })
      );
      const repo = response.repositories?.[0];

      return {
        physicalId,
        wasReplaced: false,
        attributes: definedAttributes({
          Arn: repo?.repositoryArn,
          RepositoryUri: repo?.repositoryUri,
          CreatedAt: identityTimestamp(repo?.createdAt),
        }),
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update ECR Repository ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  /**
   * AWS error text is withheld from thrown messages (persisted; may name role ARNs). `build` runs
   * twice: keep it side-effect free, pass `error` as `cause`.
   */
  private wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
    const wrapped = build(`${mask(failure.summary)}${relay}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting ECR Repository ${logicalId}: ${physicalId}`);

    const force =
      context?.forceDataDelete === true ||
      isTruthyCfnBoolean(properties?.['EmptyOnDelete']) ||
      hasCdkAutoDeleteTag(properties, ECR_AUTO_DELETE_IMAGES_TAG);

    try {
      if (recordedIdentityId(resourceType, context) !== undefined) {
        const readCreatedAt = async () => {
          const repo = (
            await this.getClient().send(
              new DescribeRepositoriesCommand({ repositoryNames: [physicalId] })
            )
          ).repositories?.[0];
          return repo?.repositoryName === physicalId
            ? identityTimestamp(repo.createdAt)
            : undefined;
        };
        try {
          await assertRecordedIdentity({
            label: 'ECR repository',
            resourceType,
            logicalId,
            physicalId,
            liveId: await readCreatedAt(),
            reread: readCreatedAt,
            context,
          });
        } catch (readError) {
          throw (
            deniedIdentityReadRefusal(readError, {
              label: 'ECR repository',
              permission: 'ecr:DescribeRepositories',
              resourceType,
              logicalId,
              physicalId,
              context,
            }) ?? readError
          );
        }
      }
      if (force) {
        this.logger.debug(
          `Force-deleting ECR Repository ${logicalId} (empty-on-delete opt-in present)`
        );
      }
      await this.getClient().send(
        new DeleteRepositoryCommand({
          repositoryName: physicalId,
          force,
        })
      );
      this.logger.debug(`Successfully deleted ECR Repository ${logicalId}`);
    } catch (error) {
      if (error instanceof RecordedIdentityError) throw error;
      if (error instanceof RepositoryNotEmptyException) {
        throw new ProvisioningError(
          `Failed to delete ECR Repository ${logicalId}: repository ${physicalId} still ` +
            `contains images. Matching CloudFormation, cdkd does not force-delete an ` +
            `image-carrying repository unless it opted in via EmptyOnDelete: true (CDK's ` +
            `emptyOnDelete) or the '${ECR_AUTO_DELETE_IMAGES_TAG}' tag (CDK's autoDeleteImages). ` +
            `Either delete the images first (aws ecr batch-delete-image), or redeploy with ` +
            `emptyOnDelete: true and destroy again.`,
          resourceType,
          logicalId,
          physicalId,
          error
        );
      }
      if (error instanceof RepositoryNotFoundException) {
        const clientRegion = await this.getClient().config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`ECR Repository ${physicalId} does not exist, skipping deletion`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete ECR Repository ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Delete classifiers read "NotFound" text as already deleted; only the typed not-found above
      // means the resource is gone.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  getDriftReadbackKeys(): string[] {
    return getDriftReadbackKeys();
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, properties, context);
  }

  getDriftUnknownPaths(resourceType: string): string[] {
    return resourceType === 'AWS::ECR::Repository' ? ['EmptyOnDelete'] : [];
  }

  canonicalizeDriftProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    if (resourceType !== 'AWS::ECR::Repository') return properties;
    const policy = properties['RepositoryPolicyText'];
    if (typeof policy !== 'string') return properties;
    const parsed = declaredMemberDocument(policy);
    if (typeof parsed !== 'object' || parsed === null) return properties;
    return { ...properties, RepositoryPolicyText: parsed };
  }

  /** A repository recreated under the same name has the same ARN; only createdAt tells them apart. */
  async resourceIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<string | ResourceNotFound | undefined> {
    if (resourceType !== 'AWS::ECR::Repository' || physicalId === '') return undefined;
    const clientRegion = await this.getClient().config.region();
    if (clientRegion !== context.expectedRegion) return undefined;
    try {
      const repo = (
        await this.getClient().send(
          new DescribeRepositoriesCommand({ repositoryNames: [physicalId] })
        )
      ).repositories?.[0];
      return repo?.repositoryName === physicalId ? identityTimestamp(repo.createdAt) : undefined;
    } catch (error) {
      if (error instanceof RepositoryNotFoundException) return RESOURCE_NOT_FOUND;
      throw error;
    }
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const explicit = resolveExplicitPhysicalId(input, 'RepositoryName');
    if (explicit) {
      try {
        const resp = await this.getClient().send(
          new DescribeRepositoriesCommand({ repositoryNames: [explicit] })
        );
        const repo = resp.repositories?.[0];
        return repo?.repositoryName
          ? {
              physicalId: explicit,
              attributes: definedAttributes({
                Arn: repo.repositoryArn,
                RepositoryUri: repo.repositoryUri,
                CreatedAt: identityTimestamp(repo.createdAt),
              }),
            }
          : null;
      } catch (err) {
        if (err instanceof RepositoryNotFoundException) return null;
        throw err;
      }
    }

    return null;
  }
}
