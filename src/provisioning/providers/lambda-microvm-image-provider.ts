import {
  LambdaMicrovmsClient,
  CreateMicrovmImageCommand,
  GetMicrovmImageCommand,
  GetMicrovmImageVersionCommand,
  UpdateMicrovmImageCommand,
  DeleteMicrovmImageCommand,
  TagResourceCommand,
  UntagResourceCommand,
  ListTagsCommand,
  ResourceNotFoundException,
  type CreateMicrovmImageRequest,
  type UpdateMicrovmImageRequest,
  type CodeArtifact,
  type Capability,
  type Logging,
  type Hooks,
  type CpuConfiguration,
  type Resources,
} from '@aws-sdk/client-lambda-microvms';
import { readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion, isResourceNotFound } from './orphan-absence-ids.js';
import { getLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { isPlainImportValue, normalizeAwsTagsToCfn, VALUE_NOT_SHOWN } from '../import-helpers.js';
import { logicalIdShown } from '../composite-id.js';
import { commandHole } from '../../utils/pasteable-command.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../tag-list.js';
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
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { unchangedBehindSecretReference } from '../secret-reference-immutable.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource } from '../created-resource-sink.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { markRedactedCause, relayedNameCollision } from '../../deployment/retryable-errors.js';
import { refuseUnreadableMicrovmImageShape } from './lambda-microvm-image-shape.js';
import {
  MICROVM_READ_WHENEVER_SET_KEYS,
  microvmBuildConfigFromVersion,
  canonicalizeMicrovmDriftPair,
} from './lambda-microvm-image-read.js';
import { coerceCfnBoolean } from '../config-shape.js';
import { readUnlessReported } from '../reported-mode.js';
import { abortableSleep, deferReadiness, throwIfReadinessAborted } from '../deferred-readiness.js';

const READBACK_KEYS: readonly string[] = ['Name', 'Tags', ...MICROVM_READ_WHENEVER_SET_KEYS];

/**
 * AWS Lambda MicroVM Image Provider
 *
 * Implements `AWS::Lambda::MicrovmImage` using the dedicated `lambda-microvms`
 * service SDK (`@aws-sdk/client-lambda-microvms`) — NOT `@aws-sdk/client-lambda`.
 * The MicroVM image APIs (`CreateMicrovmImage` / `GetMicrovmImage` /
 * `UpdateMicrovmImage` / `DeleteMicrovmImage`) live in their own service model.
 *
 * **The build is asynchronous.** `CreateMicrovmImage` returns immediately with
 * the image in `CREATING` state; Lambda then downloads the code artifact zip
 * from S3, runs the Dockerfile, starts the application, and captures a
 * Firecracker snapshot. The image reaches `CREATED` on success or
 * `CREATE_FAILED` on failure (build logs land in CloudWatch under
 * `/aws/lambda-microvms/<name>`). `create()` polls `GetMicrovmImage` until the
 * image reaches `CREATED`. `UpdateMicrovmImage` triggers the same async rebuild
 * (`UPDATING` -> `UPDATED` / `UPDATE_FAILED`).
 *
 * `CDKD_NO_WAIT=true` (or `cdkd deploy --no-wait`) short-circuits the create /
 * update poll and returns immediately with the image ARN. The build continues
 * asynchronously on the AWS side — cdkd will NOT observe a later
 * `CREATE_FAILED`, and an immediate `destroy` may race the in-flight build.
 * The Cloud Control fallback path does NOT honor `--no-wait` (it always polls
 * its request token to a terminal state), so this SDK provider is what makes
 * `--no-wait` effective for this resource type.
 *
 * **Physical id is the image ARN** (`primaryIdentifier` = `/properties/ImageArn`,
 * an AWS-assigned read-only attribute). CFn `Ref` returns the ARN. `Name` is a
 * create-only property, so a `Name` change is routed to REPLACEMENT by cdkd's
 * create-only detection (`getCreateOnlyPropertyPaths`) and never reaches
 * `update()`.
 *
 * **CFn <-> SDK shape translation.** The template carries CloudFormation-schema
 * PascalCase properties (e.g. `CodeArtifact: { Uri }`, `Tags: [{Key, Value}]`,
 * `Logging: { Disabled: true }`); the SDK expects camelCase with different
 * container shapes (`codeArtifact: { uri }`, `tags: Record<string,string>`,
 * `logging: { disabled: {} }`). The mapping helpers below translate each field
 * explicitly so this provider accepts the exact same template the Cloud Control
 * fallback would.
 *
 * **Tags update out-of-band.** `Tags` is `tagUpdatable` but is NOT a field on
 * `UpdateMicrovmImage`, so `update()` reconciles tag changes via `TagResource`
 * / `UntagResource` (no rebuild). A change limited to `Tags` skips the
 * `UpdateMicrovmImage` rebuild entirely; only a build-affecting property change
 * ({@link BUILD_AFFECTING_CFN_KEYS}) issues the async rebuild.
 */
export class LambdaMicrovmImageProvider implements ResourceProvider {
  private client: LambdaMicrovmsClient;
  private logger = getLogger().child('LambdaMicrovmImageProvider');

  // Configurable via env for test runs. Default = 30 min (180 polls x 10s):
  // a MicroVM image build runs the user's Dockerfile + boots the app +
  // snapshots, which can take several minutes. `getMinResourceTimeoutMs()`
  // lifts the deploy engine's per-resource deadline to match so the outer
  // wrapper never truncates the inner poll.
  private readonly maxPollAttempts = positiveIntFromEnv(
    process.env['CDKD_MICROVM_IMAGE_POLL_ATTEMPTS'],
    180
  );
  private readonly pollIntervalMs = positiveIntFromEnv(
    process.env['CDKD_MICROVM_IMAGE_POLL_INTERVAL_MS'],
    10000
  );

  constructor() {
    this.client = getAwsClients().lambdaMicrovms;
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Lambda::MicrovmImage',
      new Set([
        'Name',
        'BaseImageArn',
        'BaseImageVersion',
        'BuildRoleArn',
        'Description',
        'CodeArtifact',
        'Logging',
        'EgressNetworkConnectors',
        'CpuConfigurations',
        'Resources',
        'AdditionalOsCapabilities',
        'Hooks',
        'EnvironmentVariables',
        'KmsKeyIdentifier',
        'Tags',
      ]),
    ],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>([
    [
      'AWS::Lambda::MicrovmImage',
      new Map([
        ['ImageArn', 'AWS-managed read-only attribute (primaryIdentifier / physical id)'],
        ['State', 'AWS-managed read-only attribute'],
        ['LatestActiveImageVersion', 'AWS-managed read-only attribute'],
        ['LatestFailedImageVersion', 'AWS-managed read-only attribute'],
        ['CreatedAt', 'AWS-managed read-only attribute'],
        ['UpdatedAt', 'AWS-managed read-only attribute'],
      ]),
    ],
  ]);

  getMinResourceTimeoutMs(): number {
    return this.maxPollAttempts * this.pollIntervalMs;
  }

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties, context);
  }

  /**
   * Every check `create()` makes on the bag before its first AWS call; returns
   * the `CreateMicrovmImage` request it builds.
   */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): CreateMicrovmImageRequest {
    // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
    const tagList = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
    // go-to-k/cdkd#7946: a block the mappers below cannot read, ditto.
    refuseUnreadableMicrovmImageShape(properties, {
      logicalId,
      resourceType,
      replayingState: context?.replayingState,
      warn: (message) => this.logger.warn(message),
    });

    const name = properties['Name'] as string | undefined;
    const baseImageArn = properties['BaseImageArn'] as string | undefined;
    const buildRoleArn = properties['BuildRoleArn'] as string | undefined;
    const codeArtifact = mapCodeArtifact(properties['CodeArtifact']);
    const missing = [
      !name && 'Name',
      !baseImageArn && 'BaseImageArn',
      !buildRoleArn && 'BuildRoleArn',
      !codeArtifact && 'CodeArtifact.Uri',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new ProvisioningError(
        `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} required for MicroVM image ${logicalId}`,
        resourceType,
        logicalId
      );
    }

    const input: CreateMicrovmImageRequest = {
      name: name!,
      baseImageArn: baseImageArn!,
      buildRoleArn: buildRoleArn!,
      codeArtifact: codeArtifact!,
      ...buildCommonImageInput(properties),
    };
    if (tagList.length > 0) input.tags = Object.fromEntries(tagList.map((t) => [t.Key, t.Value]));
    return input;
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating MicroVM image ${logicalId}`);
    const input = this.createPreflight(logicalId, resourceType, properties, context);

    let createdArn: string | undefined;
    try {
      const response = await this.client.send(new CreateMicrovmImageCommand(input));
      const imageArn = response.imageArn;
      createdArn = imageArn;
      if (!imageArn) {
        throw new ProvisioningError(
          `CreateMicrovmImage succeeded but no imageArn returned for ${logicalId}`,
          resourceType,
          logicalId
        );
      }
      // go-to-k/cdkd#5511: reported before any wait.
      reportCreatedResource(logicalId, resourceType, imageArn);
      this.logger.debug(
        `Created MicroVM image ${logicalId}: ${imageArn} (state=${response.state})`
      );

      const noWait = process.env['CDKD_NO_WAIT'] === 'true';
      // Prefer the terminal poll result for the returned attributes (State
      // CREATED, populated version); under --no-wait fall back to the
      // still-CREATING create response.
      let latest: GetImageResult = {
        state: response.state,
        latestActiveImageVersion: response.latestActiveImageVersion,
        latestFailedImageVersion: response.latestFailedImageVersion,
        createdAt: response.createdAt,
        updatedAt: response.updatedAt,
      };
      if (!noWait) {
        latest = await this.waitForTerminalState(imageArn, logicalId, 'create');
      } else {
        this.logger.warn(
          `Skipping wait for MicroVM image ${logicalId} (CDKD_NO_WAIT=true). ` +
            `The build continues asynchronously; a CREATE_FAILED will not be observed here.`
        );
        // go-to-k/cdkd#6940: the same wait, run later if the deploy needs it.
        deferReadiness(logicalId, resourceType, imageArn, (signal) =>
          this.waitForTerminalState(imageArn, logicalId, 'create', signal)
        );
      }

      return {
        physicalId: imageArn,
        attributes: this.buildAttributes(imageArn, latest.state, {
          latestActiveImageVersion: latest.latestActiveImageVersion,
          latestFailedImageVersion: latest.latestFailedImageVersion,
          createdAt: latest.createdAt,
          updatedAt: latest.updatedAt,
        }),
      };
    } catch (error) {
      const thrown = this.wrapError(
        'create',
        logicalId,
        resourceType,
        undefined,
        error,
        context?.maskSecrets
      );
      // go-to-k/cdkd#4583: the image exists once CreateMicrovmImage returned its
      // ARN (the id delete() takes); name it for --revert-failed.
      if (createdArn) markCreatedBeforeFailure(thrown, logicalId, resourceType, createdArn);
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
    // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
    refuseUnreadableMicrovmImageShape(properties, {
      logicalId,
      resourceType,
      physicalId,
      replayingState: context?.replayingState,
      warn: (message) => this.logger.warn(message),
    });
    this.logger.debug(`Updating MicroVM image ${logicalId}: ${physicalId}`);

    // Name is create-only; cdkd's create-only detection routes a Name change to
    // REPLACEMENT before reaching here. Guard defensively: the SDK
    // UpdateMicrovmImage input has no name field, so a Name change would be
    // silently dropped if it ever slipped through. A secret-derived Name is
    // recorded as its `{{resolve:...}}` reference and handed here resolved,
    // which is no change (go-to-k/cdkd#4275): the masker arm decides, since
    // the writes below address the image by its ARN and never send the name.
    if (
      properties['Name'] !== previousProperties['Name'] &&
      !(await unchangedBehindSecretReference({
        resourceType,
        key: 'Name',
        desired: properties['Name'],
        previous: previousProperties['Name'],
        maskSecrets: context?.maskSecrets,
      }))
    ) {
      // The desired side is resolved, so it can be a secret's value.
      const mask = maskerOrIdentity(context?.maskSecrets);
      const shownName = (v: unknown): string =>
        v === undefined ? 'no value' : mask(typeof v === 'string' ? v : JSON.stringify(v));
      throw new ProvisioningError(
        `MicroVM image ${logicalId} Name is create-only and cannot be changed in place ` +
          `(from ${shownName(previousProperties['Name'])} to ${shownName(properties['Name'])}); this requires replacement.`,
        resourceType,
        logicalId,
        physicalId
      );
    }

    try {
      // Tags are `tagUpdatable` and are NOT a field on UpdateMicrovmImage —
      // they are reconciled out-of-band via TagResource / UntagResource, and a
      // tags-only change must NOT trigger an image rebuild. Reconcile them
      // first (a build rebuild below re-applies nothing tag-related).
      await this.reconcileTags(
        physicalId,
        resourceType,
        logicalId,
        properties['Tags'],
        previousProperties['Tags']
      );

      // Only issue an UpdateMicrovmImage (which triggers an async rebuild) when
      // a build-affecting property actually changed. A tags-only update skips
      // the rebuild entirely.
      const buildChanged = BUILD_AFFECTING_CFN_KEYS.some(
        (key) => JSON.stringify(properties[key]) !== JSON.stringify(previousProperties[key])
      );
      if (!buildChanged) {
        this.logger.debug(
          `MicroVM image ${logicalId}: only tags changed, skipping UpdateMicrovmImage rebuild`
        );
        const current = (await this.client.send(
          new GetMicrovmImageCommand({ imageIdentifier: physicalId })
        )) as GetImageResult;
        return {
          physicalId,
          wasReplaced: false,
          attributes: this.buildAttributes(physicalId, current.state, current),
        };
      }

      const baseImageArn = properties['BaseImageArn'] as string | undefined;
      const buildRoleArn = properties['BuildRoleArn'] as string | undefined;
      const codeArtifact = mapCodeArtifact(properties['CodeArtifact']);
      if (!baseImageArn || !buildRoleArn || !codeArtifact) {
        throw new ProvisioningError(
          `BaseImageArn, BuildRoleArn, and CodeArtifact.Uri are required to update MicroVM image ${logicalId}`,
          resourceType,
          logicalId,
          physicalId
        );
      }

      const input: UpdateMicrovmImageRequest = {
        imageIdentifier: physicalId,
        baseImageArn,
        buildRoleArn,
        codeArtifact,
        ...buildCommonImageInput(properties),
        // UpdateMicrovmImage rebuilds from the full desired config; send
        // environmentVariables explicitly (`{}` when cleared) so removing the
        // last variable is applied, not silently dropped.
        environmentVariables: mapKeyValueListToRecord(properties['EnvironmentVariables']) ?? {},
      };

      await this.client.send(new UpdateMicrovmImageCommand(input));

      const noWait = process.env['CDKD_NO_WAIT'] === 'true';
      let latest;
      if (!noWait) {
        latest = await this.waitForTerminalState(physicalId, logicalId, 'update');
      } else {
        this.logger.warn(
          `Skipping wait for MicroVM image ${logicalId} update (CDKD_NO_WAIT=true). ` +
            `The rebuild continues asynchronously.`
        );
        // go-to-k/cdkd#6940: the same wait, run later if the deploy needs it.
        deferReadiness(logicalId, resourceType, physicalId, (signal) =>
          this.waitForTerminalState(physicalId, logicalId, 'update', signal)
        );
      }

      return {
        physicalId,
        wasReplaced: false,
        attributes: this.buildAttributes(physicalId, latest?.state, {
          latestActiveImageVersion: latest?.latestActiveImageVersion,
          latestFailedImageVersion: latest?.latestFailedImageVersion,
          createdAt: latest?.createdAt,
          updatedAt: latest?.updatedAt,
        }),
      };
    } catch (error) {
      throw this.wrapError(
        'update',
        logicalId,
        resourceType,
        physicalId,
        error,
        context?.maskSecrets
      );
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting MicroVM image ${logicalId}: ${physicalId}`);

    try {
      try {
        await this.client.send(new DeleteMicrovmImageCommand({ imageIdentifier: physicalId }));
      } catch (error) {
        if (error instanceof ResourceNotFoundException) {
          const clientRegion = await this.client.config.region();
          assertRegionMatch(
            clientRegion,
            context?.expectedRegion,
            resourceType,
            logicalId,
            physicalId
          );
          this.logger.debug(`MicroVM image ${physicalId} does not exist, skipping deletion`);
          return;
        }
        throw error;
      }
      // DeleteMicrovmImage is asynchronous (DELETING -> DELETED). Poll until the
      // image is gone so the destroy leaves no orphan behind.
      await this.waitForDeleted(physicalId, logicalId);
      this.logger.debug(`Successfully deleted MicroVM image ${logicalId}`);
    } catch (error) {
      throw this.wrapError(
        'delete',
        logicalId,
        resourceType,
        physicalId,
        error,
        context?.maskSecrets
      );
    }
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    // Ref returns the ARN (handled by physicalId); ImageArn is a defensive alias.
    if (attributeName === 'ImageArn') return physicalId;

    const resp = await this.client.send(
      new GetMicrovmImageCommand({ imageIdentifier: physicalId })
    );
    switch (attributeName) {
      case 'State':
        return resp.state;
      case 'LatestActiveImageVersion':
        return resp.latestActiveImageVersion;
      case 'LatestFailedImageVersion':
        return resp.latestFailedImageVersion;
      case 'CreatedAt':
        return resp.createdAt?.toISOString();
      case 'UpdatedAt':
        return resp.updatedAt?.toISOString();
      default:
        return undefined;
    }
  }

  /**
   * Adopt an existing MicroVM image into cdkd state.
   *
   * Override-only: the image ARN must be supplied via `--resource
   * <logicalId>=<arn>`. There is no auto-lookup — MicroVM images have no
   * `aws:cdk:path` tag (AWS reserves the `aws:` tag prefix) and a bare `Name`
   * is rejected by `GetMicrovmImage` ("Invalid ARN format"), so the physical id
   * must be the image ARN. Returns `null` when the image does not exist.
   */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const arn = input.knownPhysicalId;
    if (!arn) {
      // No auto-lookup — the user must pass the image ARN via --resource.
      return null;
    }
    if (!arn.startsWith('arn:')) {
      // Names the `--resource` flag, so the logical id and the supplied id are
      // shown only when plain (go-to-k/cdkd#4273): inside cdkd's own `'...'`,
      // a `'` in the id closed the quote and the rest ran when pasted.
      throw new Error(
        `--resource override for ${logicalIdShown(input.logicalId)} must be a MicroVM image ARN ` +
          `(got ${isPlainImportValue(arn) ? `'${arn}'` : VALUE_NOT_SHOWN}). A bare image name is not accepted; use the arn:...:microvm-image:... ARN.`
      );
    }
    try {
      await this.client.send(new GetMicrovmImageCommand({ imageIdentifier: arn }));
      return { physicalId: arn, attributes: { ImageArn: arn } };
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return null;
      throw error;
    }
  }

  /** go-to-k/cdkd#7977: whether no image has the ARN `physicalId` (a DELETING one is still there). */
  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::Lambda::MicrovmImage') return undefined;
    if (!arnInRegion(physicalId, 'lambda', context.expectedRegion, /^microvm-image:[^:/]+$/)) {
      return undefined;
    }
    const probe = async (): Promise<boolean | undefined> => {
      const resp = await this.client.send(
        new GetMicrovmImageCommand({ imageIdentifier: physicalId })
      );
      return resp.imageArn === physicalId ? false : undefined;
    };
    return readAbsenceInRegion(this.client, context.expectedRegion, probe, isResourceNotFound);
  }

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return READBACK_KEYS;
  }

  /**
   * Read the AWS-current MicroVM image for `cdkd drift`: `Name` from
   * `GetMicrovmImage`, the build configuration from `GetMicrovmImageVersion`
   * on the image's active version (go-to-k/cdkd#8510; none is reported for an
   * image with no active version or one mid-build), and `Tags`
   * from `ListTags` (the authoritative tag source; the `tags` field of the
   * Get responses is not guaranteed populated). `properties` (the template)
   * shapes a declared member AWS fills in (`lambda-microvm-image-read.ts`).
   *
   * Returns `RESOURCE_NOT_FOUND` when the image is gone.
   */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    try {
      const resp = await this.client.send(
        new GetMicrovmImageCommand({ imageIdentifier: physicalId })
      );
      // While a build runs (a `--no-wait` deploy's capture) the active version
      // is the one being replaced, so no build configuration is reported.
      const settled =
        readUnlessReported(resp.state, 'CREATING') && readUnlessReported(resp.state, 'UPDATING');
      const version = settled ? resp.latestActiveImageVersion : undefined;
      // A version gone alone (DeleteMicrovmImageVersion) is read as no version;
      // the image gone between the calls makes ListTags not-found too.
      const [build, tagsResp] = await Promise.all([
        version === undefined
          ? undefined
          : this.client
              .send(
                new GetMicrovmImageVersionCommand({
                  imageIdentifier: physicalId,
                  imageVersion: version,
                })
              )
              .catch((e: unknown) => {
                if (e instanceof ResourceNotFoundException) return undefined;
                throw e;
              }),
        this.client.send(new ListTagsCommand({ Resource: physicalId })),
      ]);
      const result: Record<string, unknown> = {};
      if (resp.name !== undefined) result['Name'] = resp.name;
      if (build !== undefined) {
        Object.assign(result, microvmBuildConfigFromVersion(build, properties ?? {}));
      }
      result['Tags'] = normalizeAwsTagsToCfn(tagsResp.Tags);
      return result;
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw error;
    }
  }

  /** Every managed property is read back (go-to-k/cdkd#8510). */
  getDriftUnknownPaths(_resourceType: string): string[] {
    return [];
  }

  /**
   * go-to-k/cdkd#8510: a baseline captured before the read returned the build
   * configuration is completed with the template's values, and a read that
   * read no version compares no build member (`canonicalizeMicrovmDriftPair`).
   */
  async canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeMicrovmDriftPair(this, resourceType, baseline, aws, properties);
  }

  // -- helpers -------------------------------------------------------------

  private buildAttributes(
    imageArn: string,
    state: string | undefined,
    extra: {
      latestActiveImageVersion?: string | undefined;
      latestFailedImageVersion?: string | undefined;
      createdAt?: Date | undefined;
      updatedAt?: Date | undefined;
    }
  ): Record<string, unknown> {
    const attributes: Record<string, unknown> = { ImageArn: imageArn };
    if (state !== undefined) attributes['State'] = state;
    if (extra.latestActiveImageVersion !== undefined) {
      attributes['LatestActiveImageVersion'] = extra.latestActiveImageVersion;
    }
    if (extra.latestFailedImageVersion !== undefined) {
      attributes['LatestFailedImageVersion'] = extra.latestFailedImageVersion;
    }
    if (extra.createdAt !== undefined) attributes['CreatedAt'] = extra.createdAt.toISOString();
    if (extra.updatedAt !== undefined) attributes['UpdatedAt'] = extra.updatedAt.toISOString();
    return attributes;
  }

  /**
   * Poll `GetMicrovmImage` until the image reaches a terminal success state
   * (`CREATED` after create, `CREATED` / `UPDATED` after update). Throws on the
   * matching failure state (`CREATE_FAILED` / `UPDATE_FAILED`) or on
   * poll-cap exhaustion.
   */
  private async waitForTerminalState(
    imageArn: string,
    logicalId: string,
    operation: 'create' | 'update',
    signal?: AbortSignal
  ): Promise<GetImageResult> {
    this.logger.debug(`Waiting for MicroVM image ${imageArn} to finish ${operation}...`);

    for (let attempt = 1; attempt <= this.maxPollAttempts; attempt++) {
      throwIfReadinessAborted(signal);
      const resp = (await this.client.send(
        new GetMicrovmImageCommand({ imageIdentifier: imageArn })
      )) as GetImageResult;
      const state = resp.state;

      if (state === 'CREATED' || state === 'UPDATED') {
        this.logger.debug(`MicroVM image ${imageArn} reached ${state}`);
        return resp;
      }
      if (state === 'CREATE_FAILED' || state === 'UPDATE_FAILED') {
        throw new Error(
          `MicroVM image ${logicalId} (${imageArn}) entered ${state} during ${operation}. ` +
            `Check the build logs in CloudWatch under /aws/lambda-microvms/ to diagnose.`
        );
      }

      this.logger.debug(
        `MicroVM image ${imageArn} state: ${state} (attempt ${attempt}/${this.maxPollAttempts})`
      );
      await abortableSleep(sleep, this.pollIntervalMs, signal);
    }

    // Names `--resource-timeout`, so the logical id and the ARN are shown only
    // when plain and the duration is a quoted hole (go-to-k/cdkd#4295).
    throw new Error(
      `MicroVM image ${logicalIdShown(logicalId)} ${isPlainImportValue(imageArn) ? `(${imageArn})` : VALUE_NOT_SHOWN} did not finish ${operation} within ` +
        `${(this.maxPollAttempts * this.pollIntervalMs) / 1000}s. ` +
        `Increase --resource-timeout AWS::Lambda::MicrovmImage=${commandHole('duration')} or set CDKD_NO_WAIT=true.`
    );
  }

  /**
   * Poll `GetMicrovmImage` until it 404s (image fully deleted). Throws on
   * `DELETE_FAILED` or poll-cap exhaustion.
   */
  private async waitForDeleted(imageArn: string, logicalId: string): Promise<void> {
    for (let attempt = 1; attempt <= this.maxPollAttempts; attempt++) {
      let resp: GetImageResult;
      try {
        resp = (await this.client.send(
          new GetMicrovmImageCommand({ imageIdentifier: imageArn })
        )) as GetImageResult;
      } catch (error) {
        if (error instanceof ResourceNotFoundException) return; // gone
        throw error;
      }
      if (resp.state === 'DELETE_FAILED') {
        throw new Error(
          `MicroVM image ${logicalId} (${imageArn}) entered DELETE_FAILED. ` +
            `Check the CloudWatch build logs under /aws/lambda-microvms/ to diagnose.`
        );
      }
      this.logger.debug(
        `MicroVM image ${imageArn} state: ${resp.state} (delete attempt ${attempt}/${this.maxPollAttempts})`
      );
      await sleep(this.pollIntervalMs);
    }

    throw new Error(
      `MicroVM image ${logicalId} (${imageArn}) was not fully deleted within ` +
        `${(this.maxPollAttempts * this.pollIntervalMs) / 1000}s.`
    );
  }

  /**
   * Reconcile the resource's tags to the desired set via TagResource /
   * UntagResource (diff of the CFn `Tags` list, old vs new). Tags are NOT a
   * field on UpdateMicrovmImage, so this is the only way a tag change reaches
   * AWS on update — and it applies without an image rebuild. Both sides are
   * read through `planTagDiff` (go-to-k/cdkd#3994): an unreadable record
   * untags nothing.
   */
  private async reconcileTags(
    physicalId: string,
    resourceType: string,
    logicalId: string,
    newTags: unknown,
    oldTags: unknown
  ): Promise<void> {
    const plan = planTagDiff(oldTags, newTags);
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) {
      this.logger.warn(tagWarning);
    }
    const keysToRemove = plan.remove;
    const tagsToAdd: Record<string, string> = Object.fromEntries(plan.set);

    if (keysToRemove.length > 0) {
      await this.client.send(
        new UntagResourceCommand({ Resource: physicalId, TagKeys: keysToRemove })
      );
    }
    if (Object.keys(tagsToAdd).length > 0) {
      await this.client.send(new TagResourceCommand({ Resource: physicalId, Tags: tagsToAdd }));
    }
  }

  /**
   * The failure wrap every create / update / delete catch builds. A
   * `ProvisioningError` raised deeper passes through untouched.
   *
   * An AWS-authored failure reaches the message as its CLASS plus the
   * `--verbose` pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDeniedException` names the
   * caller's assumed-role ARN. AWS's own text goes to `debug` through the
   * operation's `maskSecrets` (`mask`), and the wrap is stamped
   * `markRedactedCause`, so the retry classifiers read the withheld text on the
   * `cause` chain. An "already exists" is restated ({@link relayedNameCollision}).
   * A cdkd-authored or transport error, or a non-`Error` throw, keeps its text;
   * the deploy engine masks a thrown message. The delete checks
   * `ResourceNotFoundException` by type before it wraps.
   */
  private wrapError(
    operation: string,
    logicalId: string,
    resourceType: string,
    physicalId: string | undefined,
    error: unknown,
    mask: ((text: string) => string) | undefined
  ): ProvisioningError {
    if (error instanceof ProvisioningError) return error;
    const cause = error instanceof Error ? error : undefined;
    // The wrapped message can carry a pasteable flag (the poll-cap refusal's
    // `--resource-timeout`) on this same line, so the logical id is shown only
    // when plain (go-to-k/cdkd#4295).
    const build = (text: string): ProvisioningError =>
      new ProvisioningError(
        `Failed to ${operation} MicroVM image ${logicalIdShown(logicalId)}: ${text}`,
        resourceType,
        logicalId,
        physicalId,
        cause
      );
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error) || !failure.redacted) return build(failure.detail);
    const m = mask ?? ((text: string) => text);
    this.logger.debug(m(build(m(failure.detail)).message));
    return markRedactedCause(build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`));
  }
}

/**
 * CFn property names whose change requires an UpdateMicrovmImage call (an async
 * image rebuild). Everything the SDK's UpdateMicrovmImage accepts EXCEPT tags
 * (which reconcile out-of-band via TagResource / UntagResource) and Name
 * (create-only). A change limited to `Tags` skips the rebuild.
 */
const BUILD_AFFECTING_CFN_KEYS = [
  'BaseImageArn',
  'BaseImageVersion',
  'BuildRoleArn',
  'Description',
  'CodeArtifact',
  'Logging',
  'EgressNetworkConnectors',
  'CpuConfigurations',
  'Resources',
  'AdditionalOsCapabilities',
  'Hooks',
  'EnvironmentVariables',
  // go-to-k/cdkd#5825: each build is a new image version, encrypted with the
  // key the request names or, when it names none, an AWS owned key. A change
  // or a removal therefore rebuilds.
  'KmsKeyIdentifier',
] as const;

/**
 * Parse a positive-integer poll-config env var, falling back to `dflt` for an
 * unset / non-numeric / non-positive value (so a garbage override cannot yield
 * `NaN`, which would make the poll loop exit immediately with a spurious
 * timeout).
 */
function positiveIntFromEnv(value: string | undefined, dflt: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

/** Minimal shape of the `GetMicrovmImage` response fields the provider reads. */
interface GetImageResult {
  state?: string | undefined;
  latestActiveImageVersion?: string | undefined;
  latestFailedImageVersion?: string | undefined;
  createdAt?: Date | undefined;
  updatedAt?: Date | undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Build the optional create/update input fields shared by both operations,
 * translating each from its CloudFormation-schema shape to the SDK shape.
 * Only defined fields are included so the request never carries `undefined`.
 */
function buildCommonImageInput(
  properties: Record<string, unknown>
): Partial<CreateMicrovmImageRequest> {
  const input: Partial<CreateMicrovmImageRequest> = {};

  if (typeof properties['BaseImageVersion'] === 'string') {
    input.baseImageVersion = properties['BaseImageVersion'];
  }
  if (typeof properties['Description'] === 'string') {
    input.description = properties['Description'];
  }
  const logging = mapLogging(properties['Logging']);
  if (logging) input.logging = logging;
  if (Array.isArray(properties['EgressNetworkConnectors'])) {
    input.egressNetworkConnectors = properties['EgressNetworkConnectors'] as string[];
  }
  const cpuConfigurations = mapCpuConfigurations(properties['CpuConfigurations']);
  if (cpuConfigurations) input.cpuConfigurations = cpuConfigurations;
  const resources = mapResources(properties['Resources']);
  if (resources) input.resources = resources;
  if (Array.isArray(properties['AdditionalOsCapabilities'])) {
    input.additionalOsCapabilities = properties['AdditionalOsCapabilities'] as Capability[];
  }
  const hooks = mapHooks(properties['Hooks']);
  if (hooks) input.hooks = hooks;
  const environmentVariables = mapKeyValueListToRecord(properties['EnvironmentVariables']);
  if (environmentVariables) input.environmentVariables = environmentVariables;
  if (typeof properties['KmsKeyIdentifier'] === 'string') {
    input.kmsKeyIdentifier = properties['KmsKeyIdentifier'];
  }

  return input;
}

function mapCodeArtifact(value: unknown): CodeArtifact | undefined {
  if (!isRecord(value)) return undefined;
  const uri = value['Uri'];
  return typeof uri === 'string' ? { uri } : undefined;
}

function mapLogging(value: unknown): Logging | undefined {
  if (!isRecord(value)) return undefined;
  // go-to-k/cdkd#7946: CloudFormation coerces a string 'true' (a String
  // parameter Ref); a strict `=== true` turned it into the default log group.
  if (coerceCfnBoolean(value['Disabled']) === true) return { disabled: {} };
  const cloudWatch = value['CloudWatch'];
  if (isRecord(cloudWatch)) {
    const cw: { logGroup?: string; logStream?: string } = {};
    if (typeof cloudWatch['LogGroup'] === 'string') cw.logGroup = cloudWatch['LogGroup'];
    if (typeof cloudWatch['LogStream'] === 'string') cw.logStream = cloudWatch['LogStream'];
    return { cloudWatch: cw };
  }
  return undefined;
}

function mapCpuConfigurations(value: unknown): CpuConfiguration[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter(isRecord)
    .map((c) => ({ architecture: c['Architecture'] as CpuConfiguration['architecture'] }));
}

function mapResources(value: unknown): Resources[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter(isRecord)
    .map((r) => Number(r['MinimumMemoryInMiB']))
    .filter((n) => Number.isFinite(n))
    .map((minimumMemoryInMiB) => ({ minimumMemoryInMiB }));
}

/**
 * Translate the CFn `Hooks` structure (PascalCase keys throughout, all leaf
 * values are strings/numbers) to the SDK `hooks` shape (camelCase keys). Safe
 * to lower-case the first character of every key recursively because Hooks
 * carries no tagged unions and no array-of-record members.
 */
function mapHooks(value: unknown): Hooks | undefined {
  if (!isRecord(value)) return undefined;
  return lowerFirstKeysDeep(value) as Hooks;
}

/**
 * Convert a CFn `[{Key, Value}]` list (`EnvironmentVariables`; `Tags` is read
 * through `tag-list.ts`) to the SDK `Record<string, string>` shape. Returns
 * `undefined` for an empty / absent list so the request omits the field.
 */
function mapKeyValueListToRecord(value: unknown): Record<string, string> | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const entry of value) {
    if (isRecord(entry) && typeof entry['Key'] === 'string') {
      out[entry['Key']] = typeof entry['Value'] === 'string' ? entry['Value'] : '';
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function lowerFirstKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(lowerFirstKeysDeep);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k.charAt(0).toLowerCase() + k.slice(1)] = lowerFirstKeysDeep(v);
    }
    return out;
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
