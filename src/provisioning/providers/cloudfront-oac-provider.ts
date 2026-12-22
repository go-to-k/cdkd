import {
  CloudFrontClient,
  CreateOriginAccessControlCommand,
  DeleteOriginAccessControlCommand,
  GetOriginAccessControlCommand,
  UpdateOriginAccessControlCommand,
  NoSuchOriginAccessControl,
  type OriginAccessControlConfig,
} from '@aws-sdk/client-cloudfront';
import { getLogger } from '../../utils/logger.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { clientDefaultsFor, type CredentialConfig } from '../../utils/ambient-client-defaults.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { CdkdError, ProvisioningError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { errorNamed, readGlobalAbsence } from '../resource-absence.js';
import type {
  CreateContext,
  ResourceProvider,
  UpdateContext,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { markNotGone } from '../not-gone.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';

export class CloudFrontOACProvider implements ResourceProvider {
  private cloudFrontClient: CloudFrontClient;
  private createClient: Promise<CloudFrontClient> | undefined;
  private readonly credentialConfig: CredentialConfig;
  private logger = getLogger().child('CloudFrontOACProvider');

  /**
   * Thrown messages are persisted: withhold AWS text (it can name role ARNs). `build` runs twice,
   * so keep it side-effect free.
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

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::CloudFront::OriginAccessControl', new Set(['OriginAccessControlConfig'])],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.cloudFrontClient = awsClients.cloudFront;
    this.credentialConfig =
      (awsClients as { credentialConfig?: CredentialConfig }).credentialConfig ?? {};
  }

  /**
   * CreateOriginAccessControl has no idempotency token: no SDK 5xx retry, or the replay collides.
   * Never adopt by name.
   */
  private getCreateClient(): Promise<CloudFrontClient> {
    const shared = this.cloudFrontClient;
    if (!(shared instanceof CloudFrontClient)) return Promise.resolve(shared);
    this.createClient ??= shared.config.region().then(
      (region) =>
        withoutServerErrorRetries(
          new CloudFrontClient({ ...clientDefaultsFor(this.credentialConfig), region })
        ),
      (error: unknown) => {
        this.createClient = undefined;
        throw error;
      }
    );
    return this.createClient;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): OriginAccessControlConfig {
    return this.createPreflight(logicalId, resourceType, properties, context);
  }

  /**
   * Must make no AWS call: it holds the checks create() makes on the bag before its first AWS
   * call.
   */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): OriginAccessControlConfig {
    return this.toSdkConfig(properties['OriginAccessControlConfig'], logicalId, resourceType);
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating CloudFront Origin Access Control ${logicalId}`);
    const config = this.createPreflight(logicalId, resourceType, properties, context);

    try {
      const response = await (
        await this.getCreateClient()
      ).send(new CreateOriginAccessControlCommand({ OriginAccessControlConfig: config }));

      const oacId = response.OriginAccessControl?.Id;
      if (!oacId) {
        throw new Error('CreateOriginAccessControl returned no OriginAccessControl.Id');
      }

      this.logger.debug(`Created CloudFront Origin Access Control: ${oacId}`);

      return {
        physicalId: oacId,
        attributes: {
          Id: oacId,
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
            `Failed to create CloudFront Origin Access Control ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            undefined,
            cause
          )
      );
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
    this.logger.debug(`Updating CloudFront Origin Access Control ${logicalId}: ${physicalId}`);
    // Even though CloudFront is global, a region mismatch means the client is for another stack.
    // Keep outside the try so the refusal is not re-wrapped.
    assertRegionMatch(
      context?.expectedRegion ? await this.cloudFrontClient.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update',
      'global'
    );

    try {
      const getResponse = await this.cloudFrontClient.send(
        new GetOriginAccessControlCommand({ Id: physicalId })
      );
      const etag = getResponse.ETag;
      if (!etag) {
        throw new Error('GetOriginAccessControl did not return ETag');
      }

      await this.cloudFrontClient.send(
        new UpdateOriginAccessControlCommand({
          Id: physicalId,
          IfMatch: etag,
          OriginAccessControlConfig: this.toSdkConfig(
            properties['OriginAccessControlConfig'],
            logicalId,
            resourceType,
            physicalId
          ),
        })
      );

      this.logger.debug(`Successfully updated CloudFront Origin Access Control ${logicalId}`);

      return {
        physicalId,
        wasReplaced: false,
        attributes: {
          Id: physicalId,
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
            `Failed to update CloudFront Origin Access Control ${logicalId}: ${text}`,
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
    this.logger.debug(`Deleting CloudFront Origin Access Control ${logicalId}: ${physicalId}`);

    try {
      let etag: string | undefined;
      try {
        const getResponse = await this.cloudFrontClient.send(
          new GetOriginAccessControlCommand({ Id: physicalId })
        );
        etag = getResponse.ETag;
      } catch (error) {
        if (error instanceof NoSuchOriginAccessControl) {
          await this.assertDeleteRegion(resourceType, logicalId, physicalId, context);
          this.logger.debug(
            `Origin Access Control ${physicalId} does not exist, skipping deletion`
          );
          return;
        }
        throw error;
      }

      if (!etag) {
        throw new Error('GetOriginAccessControl did not return ETag');
      }

      await this.cloudFrontClient.send(
        new DeleteOriginAccessControlCommand({
          Id: physicalId,
          IfMatch: etag,
        })
      );

      this.logger.debug(`Successfully deleted CloudFront Origin Access Control ${logicalId}`);
    } catch (error) {
      if (error instanceof NoSuchOriginAccessControl) {
        await this.assertDeleteRegion(resourceType, logicalId, physicalId, context);
        this.logger.debug(`Origin Access Control ${physicalId} does not exist, skipping deletion`);
        return;
      }
      if (error instanceof CdkdError) throw error;
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete CloudFront Origin Access Control ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Only the typed not-found above means gone; a `NotFound` in another failure's message must
      // not read as deleted.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- Id is the physicalId; no AWS call needed
  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'Id') {
      return physicalId;
    }

    throw new Error(
      `Unsupported attribute: ${attributeName} for AWS::CloudFront::OriginAccessControl`
    );
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return ['OriginAccessControlConfig'];
  }

  /**
   * Emit every field, using '' when AWS omits it: drift never compares a key absent from the
   * baseline.
   */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    if (resourceType !== 'AWS::CloudFront::OriginAccessControl') return undefined;

    try {
      const response = await this.cloudFrontClient.send(
        new GetOriginAccessControlCommand({ Id: physicalId })
      );
      const config = response.OriginAccessControl?.OriginAccessControlConfig;
      if (!config) return undefined;

      return {
        OriginAccessControlConfig: {
          Name: config.Name ?? '',
          Description: config.Description ?? '',
          OriginAccessControlOriginType: config.OriginAccessControlOriginType ?? '',
          SigningBehavior: config.SigningBehavior ?? '',
          SigningProtocol: config.SigningProtocol ?? '',
        },
      };
    } catch (error) {
      if (error instanceof NoSuchOriginAccessControl) return RESOURCE_NOT_FOUND;
      throw error;
    }
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::CloudFront::OriginAccessControl') return undefined;
    if (!/^[A-Z0-9]+$/.test(physicalId)) return undefined;
    return readGlobalAbsence(
      async () => {
        const { OriginAccessControl } = await this.cloudFrontClient.send(
          new GetOriginAccessControlCommand({ Id: physicalId })
        );
        return OriginAccessControl?.Id === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'NoSuchOriginAccessControl')
    );
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (!input.knownPhysicalId) return null;

    try {
      await this.cloudFrontClient.send(
        new GetOriginAccessControlCommand({ Id: input.knownPhysicalId })
      );
      return { physicalId: input.knownPhysicalId, attributes: { Id: input.knownPhysicalId } };
    } catch (error) {
      if (error instanceof NoSuchOriginAccessControl) return null;
      throw error;
    }
  }

  private toSdkConfig(
    value: unknown,
    logicalId: string,
    resourceType: string,
    physicalId?: string
  ): OriginAccessControlConfig {
    const config = (value ?? {}) as Record<string, unknown>;

    const name = config['Name'];
    const originType = config['OriginAccessControlOriginType'];
    const signingBehavior = config['SigningBehavior'];
    const signingProtocol = config['SigningProtocol'];

    const nonEmpty = (value: unknown): boolean => typeof value === 'string' && value.length > 0;

    const missing = [
      nonEmpty(name) ? undefined : 'Name',
      nonEmpty(originType) ? undefined : 'OriginAccessControlOriginType',
      nonEmpty(signingBehavior) ? undefined : 'SigningBehavior',
      nonEmpty(signingProtocol) ? undefined : 'SigningProtocol',
    ].filter((field): field is string => field !== undefined);

    if (missing.length > 0) {
      throw new ProvisioningError(
        `CloudFront Origin Access Control ${logicalId}: OriginAccessControlConfig is missing required field(s): ${missing.join(', ')}`,
        resourceType,
        logicalId,
        physicalId
      );
    }

    const description = config['Description'];

    return {
      Name: name as string,
      OriginAccessControlOriginType:
        originType as OriginAccessControlConfig['OriginAccessControlOriginType'],
      SigningBehavior: signingBehavior as OriginAccessControlConfig['SigningBehavior'],
      SigningProtocol: signingProtocol as OriginAccessControlConfig['SigningProtocol'],
      ...(typeof description === 'string' ? { Description: description } : {}),
    };
  }

  private async assertDeleteRegion(
    resourceType: string,
    logicalId: string,
    physicalId: string,
    context?: DeleteContext
  ): Promise<void> {
    const clientRegion = await this.cloudFrontClient.config.region();
    assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
  }
}
