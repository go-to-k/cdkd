import {
  LambdaClient,
  PublishLayerVersionCommand,
  DeleteLayerVersionCommand,
  GetLayerVersionByArnCommand,
  ListLayerVersionsCommand,
  ResourceNotFoundException,
  type PublishLayerVersionCommandOutput,
  type LayerVersionContentInput,
  type S3ObjectStorageMode,
  type Runtime,
  type Architecture,
} from '@aws-sdk/client-lambda';
import { readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion, isResourceNotFound } from './orphan-absence-ids.js';
import { getLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError, ResourceUpdateNotSupportedError } from '../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { markNotGone } from '../not-gone.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { generatedNameFor } from '../resource-name.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceDeleteResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import {
  createMaskedLogSinks,
  maskerOrIdentity,
  withDerivedNameMasks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../masked-retry-logger.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import {
  AmbiguousCreateLatch,
  RecentIdSet,
  isInsideWindow,
  replayedSendWindow,
  withoutServerErrorRetries,
  type AmbiguousCreateWindow,
} from './ambiguous-create.js';
import {
  collectOrphanIds,
  orphanCommandRegionArg,
  reportPossibleOrphans,
} from './orphan-report.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';

/** PublishLayerVersion has no idempotency token: a replay adds a second, untracked version. */
const publishLayerVersionLatch = new AmbiguousCreateLatch('lambda:PublishLayerVersion');
const versionsPublishedByThisProcess = new RecentIdSet();

export function resetLayerVersionCreateRetryStateForTests(): void {
  publishLayerVersionLatch.resetForTests();
  versionsPublishedByThisProcess.resetForTests();
}

/** ECMAScript date parsing needs a colon in the offset; AWS sends `+0000`. */
export function parseLayerCreatedDate(value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export const LAYER_ARN_SKIP_REASON = 'malformed LayerVersionArn in state — no delete issued';

export const LAYER_VERSION_SKIP_REASON =
  'unparsable version in state LayerVersionArn — no delete issued';

const DEPLOY_SKIP_CAVEAT =
  `NOTE this arm is ALSO reached from cdkd deploy. Since issue 1762 the DELETE of a resource ` +
  `removed from the template behaves like destroy — the record is KEPT and the next deploy ` +
  `re-attempts it — but a REPLACEMENT / rollback delete FAILS the resource instead ` +
  `(https://github.com/go-to-k/cdkd/issues/1762), leaving the old one untracked; there, remove the resource by hand.`;

function layerNameSegment(value: string): string | undefined {
  return /:layer:([^:]+)/.exec(value)?.[1];
}

const LAYER_VERSION_KEYS: readonly string[] = [
  'CompatibleArchitectures',
  'CompatibleRuntimes',
  'Description',
  'LayerName',
  'LicenseInfo',
];

export class LambdaLayerVersionProvider implements ResourceProvider {
  private lambdaClient: LambdaClient;
  private createClient: Promise<LambdaClient> | undefined;
  private logger = getLogger().child('LambdaLayerVersionProvider');
  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Lambda::LayerVersion',
      new Set([
        'LayerName',
        'Content',
        'CompatibleRuntimes',
        'CompatibleArchitectures',
        'Description',
        'LicenseInfo',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.lambdaClient = awsClients.lambda;
  }

  /**
   * Thrown messages are persisted, so AWS text is withheld. `build` runs twice (keep side-effect
   * free) and must thread `error` as `cause`.
   */
  private wrapCaughtError(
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

  /**
   * SDK retries 5xx off for publish only; same region as the shared client. A rejected region read
   * must not be cached.
   */
  private getCreateClient(): Promise<LambdaClient> {
    this.createClient ??= this.lambdaClient.config.region().then(
      (region) =>
        withoutServerErrorRetries(new LambdaClient({ ...ambientClientDefaults(), region })),
      (error: unknown) => {
        this.createClient = undefined;
        throw error;
      }
    );
    return this.createClient;
  }

  /** Detection only, never delete: a version in the window may be another deploy's. */
  private async reportPossibleLayerOrphans(
    logicalId: string,
    window: AmbiguousCreateWindow,
    log: MaskedLogSinks,
    layerName: string
  ): Promise<void> {
    const aws = pasteableAwsCommand(log.mask);
    const regionArg = await orphanCommandRegionArg(this.lambdaClient, aws);
    const versionOf = (arn: string): string => /:(\d+)$/.exec(arn)?.[1] ?? '';
    await reportPossibleOrphans(logicalId, window, log, {
      action: 'PublishLayerVersion',
      service: 'Lambda',
      listAction: 'ListLayerVersions',
      subject: `a version of layer ${log.value(layerName)}`,
      noun: 'layer version(s)',
      list: () =>
        collectOrphanIds(
          async (marker) => {
            const page = await this.lambdaClient.send(
              new ListLayerVersionsCommand({
                LayerName: layerName,
                ...(marker && { Marker: marker }),
              })
            );
            return { items: page.LayerVersions ?? [], next: page.NextMarker };
          },
          (item) =>
            item.LayerVersionArn &&
            versionOf(item.LayerVersionArn) !== '' &&
            isInsideWindow(parseLayerCreatedDate(item.CreatedDate), window) &&
            !versionsPublishedByThisProcess.has(item.LayerVersionArn)
              ? item.LayerVersionArn
              : undefined
        ),
      inspect: (id) =>
        aws`aws lambda get-layer-version --layer-name ${layerName} --version-number ${versionOf(id)}${regionArg}`.render(),
      remove: (id) =>
        aws`aws lambda delete-layer-version --layer-name ${layerName} --version-number ${versionOf(id)}${regionArg}`.render(),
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
  ): Record<string, unknown> {
    const content = properties['Content'] as Record<string, unknown> | undefined;
    if (!content) {
      throw new ProvisioningError(
        `Content is required for Lambda layer version ${logicalId}`,
        resourceType,
        logicalId
      );
    }
    return content;
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const layerName =
      (properties['LayerName'] as string | undefined) ||
      generatedNameFor('AWS::Lambda::LayerVersion', logicalId);
    const log = withDerivedNameMasks(
      this.logger,
      createMaskedLogSinks(this.logger, context?.maskSecrets),
      [
        [properties['LayerName'], layerName],
        [properties['LayerName'], layerNameSegment(layerName)],
      ]
    );
    log.debug(`Creating Lambda layer version ${logicalId}`);

    const content = this.createPreflight(logicalId, resourceType, properties, context);

    try {
      const contentInput: LayerVersionContentInput = {};
      if (content['S3Bucket']) contentInput.S3Bucket = content['S3Bucket'] as string;
      if (content['S3Key']) contentInput.S3Key = content['S3Key'] as string;
      if (content['S3ObjectVersion'])
        contentInput.S3ObjectVersion = content['S3ObjectVersion'] as string;
      if (content['S3ObjectStorageMode'])
        contentInput.S3ObjectStorageMode = content['S3ObjectStorageMode'] as S3ObjectStorageMode;

      const orphanWindow = publishLayerVersionLatch.take(logicalId);
      if (orphanWindow !== undefined) {
        await this.reportPossibleLayerOrphans(logicalId, orphanWindow, log, layerName);
      }
      const createClient = await this.getCreateClient();
      const attemptStartMs = Date.now();
      let response: PublishLayerVersionCommandOutput;
      try {
        response = await createClient.send(
          new PublishLayerVersionCommand({
            LayerName: layerName,
            Content: contentInput,
            CompatibleRuntimes: properties['CompatibleRuntimes'] as Runtime[] | undefined,
            CompatibleArchitectures: properties['CompatibleArchitectures'] as
              | Architecture[]
              | undefined,
            Description: properties['Description'] as string | undefined,
            LicenseInfo: properties['LicenseInfo'] as string | undefined,
          })
        );
      } catch (error) {
        publishLayerVersionLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
        throw error;
      }

      const layerVersionArn = response.LayerVersionArn!;
      if (layerVersionArn) versionsPublishedByThisProcess.add(layerVersionArn);
      const replayWindow = replayedSendWindow(response, attemptStartMs);
      if (replayWindow !== undefined) {
        await this.reportPossibleLayerOrphans(logicalId, replayWindow, log, layerName);
      }
      log.debug(`Successfully created Lambda layer version ${logicalId}: ${layerVersionArn}`);

      return {
        physicalId: layerVersionArn,
        attributes: {
          LayerVersionArn: layerVersionArn,
        },
      };
    } catch (error) {
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        log.mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to create Lambda layer version ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
    }
  }

  /**
   * Never publish from update(): `drift --revert` calls it, and it would only leak a duplicate
   * version.
   */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    assertRegionMatch(
      context?.expectedRegion ? await this.lambdaClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    return Promise.reject(
      new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        'AWS Lambda LayerVersion is immutable on AWS — there is no UpdateLayerVersion API; every change requires PublishLayerVersion (a new version with a new LayerVersionArn). cdkd normally classifies any LayerVersion property change as a replacement (DELETE + CREATE), so reaching this path is unexpected; re-run the deploy or change the resource definition to publish a new version.'
      )
    );
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    this.logger.debug(`Deleting Lambda layer version ${logicalId}: ${physicalId}`);

    const arnParts = physicalId.split(':');
    if (arnParts.length < 8) {
      this.logger.warn(
        `Invalid LayerVersionArn format: ${physicalId}, skipping deletion — no AWS call is ` +
          `issued, so the layer version is LEFT IN PLACE and still counts against the account's ` +
          `storage quota. Repair the physicalId in state.json and re-run, or delete the layer ` +
          `version by hand. ${DEPLOY_SKIP_CAVEAT}`
      );
      return { outcome: 'skipped', reason: LAYER_ARN_SKIP_REASON };
    }
    const layerName = arnParts[6]!;
    const versionNumber = parseInt(arnParts[7]!, 10);

    if (isNaN(versionNumber)) {
      this.logger.warn(
        `Could not parse version number from ARN: ${physicalId}, skipping deletion — no AWS ` +
          `call is issued, so the layer version is LEFT IN PLACE and still counts against the ` +
          `account's storage quota. Repair the physicalId in state.json and re-run, or delete ` +
          `the layer version by hand. ${DEPLOY_SKIP_CAVEAT}`
      );
      return { outcome: 'skipped', reason: LAYER_VERSION_SKIP_REASON };
    }

    try {
      await this.lambdaClient.send(
        new DeleteLayerVersionCommand({
          LayerName: layerName,
          VersionNumber: versionNumber,
        })
      );
      this.logger.debug(`Successfully deleted Lambda layer version ${logicalId}`);
    } catch (error) {
      if (error instanceof ResourceNotFoundException) {
        const clientRegion = await this.lambdaClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`Lambda layer version ${physicalId} does not exist, skipping deletion`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete Lambda layer version ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Only the typed not-found above means gone: delete classifiers read `NotFoundException` in
      // a wrapped message as already deleted.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    let resp;
    try {
      resp = await this.lambdaClient.send(new GetLayerVersionByArnCommand({ Arn: physicalId }));
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }

    const result: Record<string, unknown> = {};

    const arnParts = physicalId.split(':');
    if (arnParts.length >= 7 && arnParts[6]) {
      result['LayerName'] = arnParts[6];
    }

    if (resp.Description !== undefined && resp.Description !== '') {
      result['Description'] = resp.Description;
    }
    if (resp.CompatibleRuntimes !== undefined && resp.CompatibleRuntimes.length > 0) {
      result['CompatibleRuntimes'] = [...resp.CompatibleRuntimes];
    }
    if (resp.CompatibleArchitectures !== undefined && resp.CompatibleArchitectures.length > 0) {
      result['CompatibleArchitectures'] = [...resp.CompatibleArchitectures];
    }
    if (resp.LicenseInfo !== undefined && resp.LicenseInfo !== '') {
      result['LicenseInfo'] = resp.LicenseInfo;
    }

    return result;
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::Lambda::LayerVersion' ? LAYER_VERSION_KEYS : [];
  }

  getDriftUnknownPaths(): string[] {
    return ['Content'];
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId) {
      try {
        await this.lambdaClient.send(
          new GetLayerVersionByArnCommand({ Arn: input.knownPhysicalId })
        );
        return { physicalId: input.knownPhysicalId, attributes: {} };
      } catch (err) {
        if (err instanceof ResourceNotFoundException) return null;
        throw err;
      }
    }

    return null;
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::Lambda::LayerVersion') return undefined;
    if (!arnInRegion(physicalId, 'lambda', context.expectedRegion, /^layer:[^:]+:\d+$/)) {
      return undefined;
    }
    return readAbsenceInRegion(
      this.lambdaClient,
      context.expectedRegion,
      async () => {
        const resp = await this.lambdaClient.send(
          new GetLayerVersionByArnCommand({ Arn: physicalId })
        );
        return resp.LayerVersionArn === physicalId ? false : undefined;
      },
      isResourceNotFound
    );
  }
}
