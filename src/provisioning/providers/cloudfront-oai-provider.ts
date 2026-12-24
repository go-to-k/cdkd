import {
  CloudFrontClient,
  CreateCloudFrontOriginAccessIdentityCommand,
  DeleteCloudFrontOriginAccessIdentityCommand,
  GetCloudFrontOriginAccessIdentityCommand,
  GetCloudFrontOriginAccessIdentityConfigCommand,
  ListCloudFrontOriginAccessIdentitiesCommand,
  UpdateCloudFrontOriginAccessIdentityCommand,
  NoSuchCloudFrontOriginAccessIdentity,
} from '@aws-sdk/client-cloudfront';
import { getLogger } from '../../utils/logger.js';
import { definedAttributes } from '../attribute-map.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { CdkdError, ProvisioningError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { errorNamed, readGlobalAbsence } from '../resource-absence.js';
import { readConfigString } from '../config-shape.js';
import { hasOwnKey } from '../../utils/own-keys.js';
import { noteTokenCreated, reserveStackCreateToken } from './create-token-ledger.js';
import { sendTokenCreate } from './create-token-send.js';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../types/resource.js';
import type {
  ResourceProvider,
  CreateContext,
  UpdateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
} from '../../types/resource.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';

const OAI_KEYS: readonly string[] = ['CloudFrontOriginAccessIdentityConfig'];

export class CloudFrontOAIProvider implements ResourceProvider {
  private cloudFrontClient: CloudFrontClient;
  private logger = getLogger().child('CloudFrontOAIProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::CloudFront::CloudFrontOriginAccessIdentity',
      new Set(['CloudFrontOriginAccessIdentityConfig']),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.cloudFrontClient = awsClients.cloudFront;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): string {
    return this.createPreflight(logicalId, resourceType, properties, context);
  }

  /** Must make no AWS call: runs before a destroy-then-create replacement deletes the old resource. */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): string {
    const config = properties['CloudFrontOriginAccessIdentityConfig'] as
      | Record<string, unknown>
      | undefined;
    try {
      return readConfigString(
        config,
        'Comment',
        '',
        'AWS::CloudFront::CloudFrontOriginAccessIdentity CloudFrontOriginAccessIdentityConfig'
      );
    } catch (error) {
      throw wrapOaiCreateError(this, logicalId, resourceType, error, context);
    }
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating CloudFront OAI ${logicalId}`);

    const comment = this.createPreflight(logicalId, resourceType, properties, context);
    try {
      const reservation = await reserveStackCreateToken({
        logicalId,
        resourceType,
        immutableInputs: [],
        maxLength: 64,
      });
      const response = await sendTokenCreate(reservation.value, () =>
        this.cloudFrontClient.send(
          new CreateCloudFrontOriginAccessIdentityCommand({
            CloudFrontOriginAccessIdentityConfig: {
              // CloudFront returns the original identity for a repeated CallerReference
              // account-wide, so scope it to stack and region.
              CallerReference: reservation.value,
              Comment: comment,
            },
          })
        )
      );

      const oai = response.CloudFrontOriginAccessIdentity!;
      const oaiId = oai.Id!;
      noteTokenCreated(reservation.value, resourceType, oaiId);
      const s3CanonicalUserId = oai.S3CanonicalUserId!;

      this.logger.debug(`Created CloudFront OAI: ${oaiId}`);

      return {
        physicalId: oaiId,
        attributes: {
          Id: oaiId,
          S3CanonicalUserId: s3CanonicalUserId,
        },
      };
    } catch (error) {
      throw wrapOaiCreateError(this, logicalId, resourceType, error, context);
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating CloudFront OAI ${logicalId}: ${physicalId}`);
    // CloudFront is global, so check the client's region up front; outside the try so the refusal
    // is not re-wrapped.
    assertRegionMatch(
      context?.expectedRegion ? await this.cloudFrontClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update',
      'global'
    );

    const config = properties['CloudFrontOriginAccessIdentityConfig'] as
      | Record<string, unknown>
      | undefined;
    try {
      const comment = readConfigString(
        config,
        'Comment',
        '',
        'AWS::CloudFront::CloudFrontOriginAccessIdentity CloudFrontOriginAccessIdentityConfig'
      );

      const getResponse = await this.cloudFrontClient.send(
        new GetCloudFrontOriginAccessIdentityCommand({ Id: physicalId })
      );
      const etag = getResponse.ETag;
      if (!etag) {
        throw new Error('GetCloudFrontOriginAccessIdentity did not return ETag');
      }

      // CallerReference is immutable: send back the one AWS returns, never a re-derived one.
      const callerReference =
        getResponse.CloudFrontOriginAccessIdentity?.CloudFrontOriginAccessIdentityConfig
          ?.CallerReference;
      if (!callerReference) {
        throw new ProvisioningError(
          `GetCloudFrontOriginAccessIdentity returned no CallerReference for ${logicalId} (${physicalId}), which an update must send back unchanged`,
          resourceType,
          logicalId,
          physicalId
        );
      }

      await this.cloudFrontClient.send(
        new UpdateCloudFrontOriginAccessIdentityCommand({
          Id: physicalId,
          IfMatch: etag,
          CloudFrontOriginAccessIdentityConfig: {
            CallerReference: callerReference,
            Comment: comment,
          },
        })
      );

      this.logger.debug(`Successfully updated CloudFront OAI ${logicalId}`);

      return {
        physicalId,
        wasReplaced: false,
        attributes: {
          Id: physicalId,
          S3CanonicalUserId: getResponse.CloudFrontOriginAccessIdentity?.S3CanonicalUserId,
        },
      };
    } catch (error) {
      if (error instanceof CdkdError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update CloudFront OAI ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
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
    this.logger.debug(`Deleting CloudFront OAI ${logicalId}: ${physicalId}`);

    try {
      let etag: string;
      try {
        const getResponse = await this.cloudFrontClient.send(
          new GetCloudFrontOriginAccessIdentityCommand({ Id: physicalId })
        );
        etag = getResponse.ETag!;
      } catch (error) {
        if (error instanceof NoSuchCloudFrontOriginAccessIdentity) {
          const clientRegion = await this.cloudFrontClient.config.region();
          assertRegionMatch(
            clientRegion,
            context?.expectedRegion,
            resourceType,
            logicalId,
            physicalId
          );
          this.logger.debug(`OAI ${physicalId} does not exist, skipping deletion`);
          return;
        }
        throw error;
      }

      await this.cloudFrontClient.send(
        new DeleteCloudFrontOriginAccessIdentityCommand({
          Id: physicalId,
          IfMatch: etag,
        })
      );

      this.logger.debug(`Successfully deleted CloudFront OAI ${logicalId}`);
    } catch (error) {
      if (error instanceof NoSuchCloudFrontOriginAccessIdentity) {
        const clientRegion = await this.cloudFrontClient.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`OAI ${physicalId} does not exist, skipping deletion`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete CloudFront OAI ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  /**
   * Listing summaries carry no CallerReference. A failed read must throw, except for an identity
   * deleted meanwhile: the token cannot be proven unheld.
   */
  async findByCreateToken(resourceType: string, token: string): Promise<string[]> {
    if (resourceType !== 'AWS::CloudFront::CloudFrontOriginAccessIdentity') {
      throw new Error(`${resourceType} takes no create token`);
    }
    const ids: string[] = [];
    let marker: string | undefined;
    do {
      const page = await this.cloudFrontClient.send(
        new ListCloudFrontOriginAccessIdentitiesCommand({ ...(marker && { Marker: marker }) })
      );
      const list = page.CloudFrontOriginAccessIdentityList;
      for (const { Id } of list?.Items ?? []) {
        if (Id === undefined) throw new Error('the listing answered an identity with no Id');
        try {
          const { CloudFrontOriginAccessIdentityConfig: config } = await this.cloudFrontClient.send(
            new GetCloudFrontOriginAccessIdentityConfigCommand({ Id })
          );
          if (config?.CallerReference === token) ids.push(Id);
        } catch (error) {
          if (!(error instanceof NoSuchCloudFrontOriginAccessIdentity)) throw error;
        }
      }
      marker = list?.IsTruncated === true ? list.NextMarker : undefined;
      if (list?.IsTruncated === true && marker === undefined) {
        throw new Error('the listing was truncated with no NextMarker');
      }
    } while (marker !== undefined);
    return ids;
  }

  /**
   * Thrown messages are persisted: withhold AWS text (it can name role ARNs). `build` runs twice,
   * so keep it side-effect free.
   */
  wrapCaughtError(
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

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'Id') {
      return physicalId;
    }

    if (attributeName === 'S3CanonicalUserId') {
      const response = await this.cloudFrontClient.send(
        new GetCloudFrontOriginAccessIdentityCommand({ Id: physicalId })
      );
      return response.CloudFrontOriginAccessIdentity?.S3CanonicalUserId;
    }

    throw new Error(
      `Unsupported attribute: ${attributeName} for AWS::CloudFront::CloudFrontOriginAccessIdentity`
    );
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    try {
      const resp = await this.cloudFrontClient.send(
        new GetCloudFrontOriginAccessIdentityCommand({ Id: physicalId })
      );
      const config = resp.CloudFrontOriginAccessIdentity?.CloudFrontOriginAccessIdentityConfig;
      if (!config) return undefined;
      const inner: Record<string, unknown> = {};
      if (config.Comment !== undefined) inner['Comment'] = config.Comment;
      return {
        CloudFrontOriginAccessIdentityConfig: inner,
      };
    } catch (err) {
      if (err instanceof NoSuchCloudFrontOriginAccessIdentity) return RESOURCE_NOT_FOUND;
      throw err;
    }
  }

  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::CloudFront::CloudFrontOriginAccessIdentity' ? OAI_KEYS : [];
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::CloudFront::CloudFrontOriginAccessIdentity') return undefined;
    if (!/^[A-Z0-9]+$/.test(physicalId)) return undefined;
    return readGlobalAbsence(
      async () => {
        const { CloudFrontOriginAccessIdentity } = await this.cloudFrontClient.send(
          new GetCloudFrontOriginAccessIdentityCommand({ Id: physicalId })
        );
        return CloudFrontOriginAccessIdentity?.Id === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'NoSuchCloudFrontOriginAccessIdentity')
    );
  }

  /**
   * CallerReference is not a CFn member, but old state records may hold one; drop it from both
   * drift sides.
   */
  canonicalizeDriftProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return withoutCallerReference(resourceType, properties);
  }

  canonicalizeUnsettledProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return withoutCallerReference(resourceType, properties);
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (!input.knownPhysicalId) return null;
    let resp;
    try {
      resp = await this.cloudFrontClient.send(
        new GetCloudFrontOriginAccessIdentityCommand({ Id: input.knownPhysicalId })
      );
    } catch (err) {
      if (err instanceof NoSuchCloudFrontOriginAccessIdentity) return null;
      throw err;
    }
    return {
      physicalId: input.knownPhysicalId,
      attributes: definedAttributes({
        Id: input.knownPhysicalId,
        S3CanonicalUserId: resp.CloudFrontOriginAccessIdentity?.S3CanonicalUserId,
      }),
    };
  }
}

function withoutCallerReference(
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::CloudFront::CloudFrontOriginAccessIdentity') return properties;
  const config = properties['CloudFrontOriginAccessIdentityConfig'];
  if (
    typeof config !== 'object' ||
    config === null ||
    Array.isArray(config) ||
    !hasOwnKey(config, 'CallerReference')
  ) {
    return properties;
  }
  const { CallerReference: _dropped, ...rest } = config as Record<string, unknown>;
  return { ...properties, CloudFrontOriginAccessIdentityConfig: rest };
}

function wrapOaiCreateError(
  provider: CloudFrontOAIProvider,
  logicalId: string,
  resourceType: string,
  error: unknown,
  context?: CreateContext
): ProvisioningError {
  const cause = error instanceof Error ? error : undefined;
  return provider.wrapCaughtError(
    maskerOrIdentity(context?.maskSecrets),
    error,
    (text) =>
      new ProvisioningError(
        `Failed to create CloudFront OAI ${logicalId}: ${text}`,
        resourceType,
        logicalId,
        undefined,
        cause
      )
  );
}
