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
import { reserveStackCreateToken } from './create-token-ledger.js';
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

/** go-to-k/cdkd#8234: the AWS::CloudFront::CloudFrontOriginAccessIdentity keys readCurrentState reports whenever set. */
const OAI_KEYS: readonly string[] = ['CloudFrontOriginAccessIdentityConfig'];

/**
 * SDK Provider for AWS::CloudFront::CloudFrontOriginAccessIdentity
 *
 * A direct SDK provider. Cloud Control manages this type correctly (create and
 * delete re-measured for issue #4091), so it is NOT a `'cc-broken'` sticky
 * exemption; an earlier "CC DELETE fails" note here no longer held.
 */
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

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): string {
    return this.createPreflight(logicalId, resourceType, properties, context);
  }

  /**
   * Every check `create()` makes on the bag before any AWS call, returning
   * the `Comment` it sends. Makes no call. A malformed container is wrapped
   * by the same helper as the create's catch, so it surfaces as the same
   * ProvisioningError as every other failure of `create()`, rather than
   * escaping untyped into the deploy engine's retry loop.
   */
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

  /**
   * Create a CloudFront Origin Access Identity
   */
  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating CloudFront OAI ${logicalId}`);

    const comment = this.createPreflight(logicalId, resourceType, properties, context);
    try {
      // `reserveStackCreateToken` adds the stack's create-token ledger
      // (go-to-k/cdkd#4438): its nonce is replaced whenever cdkd lets go of
      // resources it made, so an identity a destroy or `cdkd orphan` left
      // behind is not handed back to the stack's next create.
      const reservation = await reserveStackCreateToken({
        logicalId,
        immutableInputs: [],
        maxLength: 64,
      });
      const response = await this.cloudFrontClient.send(
        new CreateCloudFrontOriginAccessIdentityCommand({
          CloudFrontOriginAccessIdentityConfig: {
            // CloudFront answers a repeated CallerReference whose config is
            // identical with the ORIGINAL identity, account-wide. A bare
            // logical id is therefore shared by every copy of this stack in
            // the account (CDK's default OAI comment is a constant), and the
            // second copy was handed the first one's identity — so the
            // reference is scoped to the stack and region (go-to-k/cdkd#4428).
            // Still deterministic, so a retry after a lost response is
            // answered with the identity the first attempt made.
            CallerReference: reservation.value,
            Comment: comment,
          },
        })
      );

      const oai = response.CloudFrontOriginAccessIdentity!;
      const oaiId = oai.Id!;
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

  /**
   * Update a CloudFront Origin Access Identity.
   *
   * Only the `Comment` field is mutable on an OAI; `CallerReference` is set
   * by cdkd at create time and cannot be changed, so the update sends back the
   * one read from AWS -- a bare logical id for an identity created before
   * go-to-k/cdkd#4428, the stack-scoped token since -- and refuses when AWS
   * returns none rather than re-deriving it. AWS exposes a single
   * `UpdateCloudFrontOriginAccessIdentity` call that requires the current
   * `ETag` (fetched via `GetCloudFrontOriginAccessIdentity`) and overwrites
   * the entire `CloudFrontOriginAccessIdentityConfig`.
   *
   * Used by `cdkd drift --revert` to push the cdkd-state Comment back into
   * AWS; on the normal deploy path this is also exercised when a user
   * tweaks the Comment in their CDK code.
   */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating CloudFront OAI ${logicalId}: ${physicalId}`);
    // go-to-k/cdkd#2613: CloudFront is global -- the SDK sends every region to
    // cloudfront.amazonaws.com -- but the client's configured region is the
    // stack's region (it is built from the shared client options, not pinned
    // to us-east-1), so a mismatch with the recorded region means this client
    // was not built for the stack the record belongs to. Refused before the
    // first call (delete() compares the regions only on a NotFound), outside
    // the try so the refusal is not re-labelled as an AWS failure; the
    // client's region is read only when there is a recorded one to compare with.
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
      // Inside the try so a malformed container surfaces as a ProvisioningError
      // like every other failure of this method, rather than escaping untyped
      // into the deploy engine's retry loop.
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

      // CallerReference is immutable, so the update must send back exactly the
      // one the identity was created with. It is never re-derived: an identity
      // created before go-to-k/cdkd#4428 carries its bare logical id, one
      // created since carries the stack-scoped token, and a guess between them
      // is rejected by AWS at best.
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

  /**
   * Delete a CloudFront Origin Access Identity
   *
   * Requires fetching the ETag first, then passing it as IfMatch for deletion.
   */
  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting CloudFront OAI ${logicalId}: ${physicalId}`);

    try {
      // Get the current ETag (required for deletion)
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

      // Delete the OAI with the ETag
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
   * go-to-k/cdkd#7710: the ids of the identities whose `CallerReference` is a
   * ledger's create token. The listing's summaries carry no `CallerReference`,
   * so each identity's config is read. Throws when a page or a config read
   * fails (one deleted meanwhile is skipped): the caller then cannot tell the
   * token is unheld.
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
   * The failure wrap the create, update and delete catches throw.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDenied` names the caller's
   * assumed-role ARN. AWS's own text goes to `debug` through the operation's
   * masker, and the wrap is stamped `markRedactedCause`, so the retry
   * classifiers read the withheld text on the `cause` chain. An "already
   * exists" (`CloudFrontOriginAccessIdentityAlreadyExists`, a reused
   * `CallerReference` with another config) is restated
   * ({@link relayedNameCollision}). A cdkd-authored or transport error keeps
   * its text, masked, stamped only when the mask changed it
   * (`wrapMaskedAwsError`, issue #4244); a non-`Error` throw is withheld like
   * an AWS one, unstamped (it has no chain). The delete catch tests not-found
   * before it wraps.
   *
   * `build` must thread `error` as `cause`, and runs twice, so it must stay a
   * side-effect-free constructor call. Not private: `wrapOaiCreateError`
   * (the create's catch and its pre-flight) calls it.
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

  /**
   * Get resource attribute (for Fn::GetAtt resolution)
   */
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

  /**
   * Read the AWS-current OAI configuration in CFn-property shape.
   *
   * Issues a single `GetCloudFrontOriginAccessIdentity` and surfaces the
   * `CloudFrontOriginAccessIdentityConfig.Comment` key — the config's only
   * CloudFormation member. The `CallerReference` the read also returns is
   * cdkd's own create token, not a CloudFormation member, so it is left out
   * (see `canonicalizeDriftProperties`).
   *
   * Returns `RESOURCE_NOT_FOUND` when the OAI is gone
   * (`NoSuchCloudFrontOriginAccessIdentity`).
   */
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

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(resourceType: string): readonly string[] {
    return resourceType === 'AWS::CloudFront::CloudFrontOriginAccessIdentity' ? OAI_KEYS : [];
  }

  /**
   * go-to-k/cdkd#7977: `GetCloudFrontOriginAccessIdentity` on the id, gone on
   * `NoSuchCloudFrontOriginAccessIdentity`. CloudFront is global: the id names one OAI from any region.
   */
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
   * go-to-k/cdkd#8448: drop `CloudFrontOriginAccessIdentityConfig.CallerReference`
   * from both drift sides. It is not a CloudFormation member (the schema's
   * config is closed on `Comment`), so no template sets it: cdkd mints its own
   * at create and the deploy pre-flight refuses a template carrying one
   * (#7944). A record written before that refusal may still hold the template's
   * value, which would compare against a readback that, in CloudFormation
   * shape, has none. It is not declared drift-unknown: the read returns it.
   */
  canonicalizeDriftProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return withoutCallerReference(resourceType, properties);
  }

  /**
   * go-to-k/cdkd#8448: the same drop for the proof after `update()`. It proves
   * nothing settled unread: `update()` never sends the bag's `CallerReference`,
   * it sends back the immutable one it reads from AWS.
   */
  canonicalizeUnsettledProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return withoutCallerReference(resourceType, properties);
  }

  /**
   * Adopt an existing CloudFront Origin Access Identity into cdkd state.
   *
   * **Explicit override only.** OAIs do not support tags — their identity
   * is the `CallerReference` set at create time, plus the auto-generated
   * `Id`. There is no `aws:cdk:path` tag API to look up by; CloudFront's
   * `ListCloudFrontOriginAccessIdentities` returns Id/Comment/CallerReference
   * but no tags.
   *
   * Users adopting an existing OAI should pass
   * `--resource <logicalId>=<oaiId>` (e.g. `E1ABCDEF123456`).
   *
   * The override is read back (issue #3627): `S3CanonicalUserId` is the
   * attribute an S3 bucket policy grants the OAI by, `create()` records it,
   * and the resolver cannot build it from the id. Returns `null` when no OAI
   * exists behind the id.
   */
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

/**
 * `properties` without `CloudFrontOriginAccessIdentityConfig.CallerReference`,
 * a member CloudFormation does not have (go-to-k/cdkd#8448). Non-mutating; the
 * input by identity when nothing applies.
 */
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

/**
 * The error `create()` throws for a failure of its own (`Failed to create
 * CloudFront OAI ...`), shared by its catch and its pre-flight so the two
 * throw the same text.
 */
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
