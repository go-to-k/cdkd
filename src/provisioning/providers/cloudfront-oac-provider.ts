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

/**
 * SDK Provider for AWS::CloudFront::OriginAccessControl
 *
 * An Origin Access Control (OAC) is the modern replacement for an Origin
 * Access Identity and is what `S3BucketOrigin.withOriginAccessControl()`
 * synthesizes, so it appears in essentially every CloudFront + S3 CDK stack.
 * Before this provider it was the only resource in such a stack without an
 * SDK Provider and therefore routed through the Cloud Control API, paying
 * ProgressEvent polling (measured ~2.3s on the deploy critical path) for a
 * `CreateOriginAccessControl` call that returns synchronously. Because the
 * Distribution references the OAC, that latency delayed everything downstream.
 *
 * All four CloudFront OAC APIs are synchronous; `Update`/`Delete` additionally
 * require the resource's current `ETag` as `IfMatch`, fetched with
 * `GetOriginAccessControl`.
 */
export class CloudFrontOACProvider implements ResourceProvider {
  private cloudFrontClient: CloudFrontClient;
  private createClient: Promise<CloudFrontClient> | undefined;
  /** The credential half of the `AwsClients` `cloudFrontClient` came from (#4639). */
  private readonly credentialConfig: CredentialConfig;
  private logger = getLogger().child('CloudFrontOACProvider');

  /**
   * The failure wrap this provider's create, update and delete catches throw.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDenied` names the caller's
   * assumed-role ARN. AWS's own text goes to `debug` through the operation's
   * masker, and the wrap is stamped `markRedactedCause`, so the retry
   * classifiers read the withheld text on the `cause` chain. An "already
   * exists" is restated ({@link relayedNameCollision}), so a create-first
   * replacement still recognises the collision. A cdkd-authored or transport
   * error keeps its text, masked, stamped only when the mask changed it
   * (`wrapMaskedAwsError`, issue #4244); a non-`Error` throw is withheld like
   * an AWS one, unstamped (it has no chain). A delete catch tests not-found
   * before it wraps.
   *
   * `build` must thread `error` as `cause`, and runs twice, so it must stay a
   * side-effect-free constructor call.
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
    // A test double may carry no `credentialConfig`: degrade to `{}`, as
    // `ambientCredentialConfig` does.
    this.credentialConfig =
      (awsClients as { credentialConfig?: CredentialConfig }).credentialConfig ?? {};
  }

  /**
   * The client `CreateOriginAccessControl` goes through: SDK retries on,
   * except a 5xx (`withoutServerErrorRetries`, issue #4639). Separate so every
   * other call -- and every other provider sharing `getAwsClients().cloudFront`
   * -- keeps the full SDK retry. Built in the shared client's REGION (read
   * from it, as `config.region()` resolves it), and with the credentials of
   * the SAME `AwsClients` that client came from, read at construction, so a
   * later `setAwsClients` switch cannot give the create another identity. The
   * PROMISE is cached, so two creates on a cold provider build one client; a
   * rejected region read is not cached, so the next create retries it. A
   * shared client that is not a `CloudFrontClient` -- a unit-test double -- is
   * used as is: `AwsClients` always supplies a real one.
   *
   * `CreateOriginAccessControl` carries no idempotency token and an OAC name
   * is unique per account, so the SDK's own replay of a 5xx whose request had
   * succeeded collides with the OAC the first send made, and that
   * `OriginAccessControlAlreadyExists` surfaced from the engine's FIRST
   * attempt as a name somebody else holds. Refused here, the 5xx reaches the
   * deploy engine's retry, which marks the create as possibly replayed
   * (`withRetry`, #3978). Nothing is adopted on that collision: a name is not
   * attribution (`docs/provider-rules.md`, "Adopt only on EXACT attribution").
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

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): OriginAccessControlConfig {
    return this.createPreflight(logicalId, resourceType, properties, context);
  }

  /**
   * Every check `create()` makes on the bag before any AWS call (the required
   * config fields), returning the SDK config it sends. Makes no call.
   */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): OriginAccessControlConfig {
    return this.toSdkConfig(properties['OriginAccessControlConfig'], logicalId, resourceType);
  }

  /**
   * Create a CloudFront Origin Access Control.
   *
   * `CreateOriginAccessControl` is synchronous — the response already carries
   * the generated `Id`, so there is nothing to poll or wait for.
   */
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

  /**
   * Update a CloudFront Origin Access Control.
   *
   * `UpdateOriginAccessControl` overwrites the whole
   * `OriginAccessControlConfig` and requires the resource's current `ETag` as
   * `IfMatch`, so the update is a `Get` (for the ETag) followed by the
   * `Update` itself. Every field of the config is mutable in place — an OAC
   * is never replaced by a property change.
   */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating CloudFront Origin Access Control ${logicalId}: ${physicalId}`);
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
      // Pass through cdkd-typed errors untouched (#1272): re-labelling an inner
      // ProvisioningError replaces its precise message with this outer one.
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

  /**
   * Delete a CloudFront Origin Access Control.
   *
   * `DeleteOriginAccessControl` requires the current `ETag` as `IfMatch`, so
   * the delete is a `Get` followed by the `Delete`. A `NoSuchOriginAccessControl`
   * from EITHER call is treated as idempotent success, but only after
   * `assertRegionMatch()` confirms the client is pointed at the region the
   * resource was created in (a region mismatch would otherwise silently
   * "succeed" while leaving the real resource behind).
   *
   * A `Get` that succeeds but carries no `ETag` is a hard error here for the
   * same reason it is in {@link update}: `IfMatch: undefined` reaches AWS as
   * a missing required parameter, and the resulting SDK/AWS rejection says
   * nothing about the `Get` being what came back short. On the DELETE path
   * that opacity is worse than on update — the failure surfaces during
   * `cdkd destroy`, where the user's next question is "is the OAC still
   * there?", so the message has to name the actual cause.
   */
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
      // The wrap names an AWS failure by its CLASS, and the delete classifiers
      // read `NotFoundException` in a message as "already deleted": only the
      // typed not-found above means this resource is gone (go-to-k/cdkd#2319).
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }
  }

  /**
   * Get resource attribute (for Fn::GetAtt resolution).
   *
   * `Id` is the type's only read-only attribute in the CFn schema, and it IS
   * the physical id, so no AWS call is needed.
   */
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

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return ['OriginAccessControlConfig'];
  }

  /**
   * Read the AWS-current OAC configuration in CFn-property shape.
   *
   * The CFn `OriginAccessControlConfig` field names and the SDK's are
   * identical, so the reverse mapping is a straight per-field copy.
   *
   * Every field is emitted unconditionally, with `?? ''` standing in for an
   * AWS response that omits it (docs/provider-rules.md#readcurrentstate-for-drift-detection): the
   * optional `Description` is user-controllable and mutable, so dropping the
   * key when AWS returns nothing would leave it out of `observedProperties`
   * on a stack that never templated it — and the drift comparator's
   * keys-from-state walk would then never notice a console-side edit. The
   * `properties` fallback baseline is unaffected, since that walk only
   * descends into keys the template itself carries.
   *
   * Returns `RESOURCE_NOT_FOUND` when the OAC is gone
   * (`NoSuchOriginAccessControl`), `undefined` for another type.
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

  /**
   * go-to-k/cdkd#7977: `GetOriginAccessControl` on the id, gone on
   * `NoSuchOriginAccessControl`. CloudFront is global: the id names one OAC from any region.
   */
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

  /**
   * Adopt an existing CloudFront Origin Access Control into cdkd state.
   *
   * **Explicit override only.** An OAC carries no tags (CloudFront's tagging
   * APIs cover distributions / streaming distributions, not OACs) and has no
   * template-supplied physical name — the physical id is the AWS-generated
   * `E...` id, while the config's `Name` is a display field that AWS does not
   * accept as a lookup key. Users adopting an existing OAC pass
   * `--resource <logicalId>=<oacId>`; the id is verified with a single
   * `GetOriginAccessControl` so a typo reports not-found instead of poisoning
   * state.
   */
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

  /**
   * Map the CFn `OriginAccessControlConfig` property onto the SDK's
   * `OriginAccessControlConfig` shape.
   *
   * The two shapes use identical field names, so this is a field-by-field
   * copy that exists to (a) fail loudly when a required field is missing
   * rather than letting the SDK reject with an opaque serialization error,
   * and (b) keep unknown extra keys out of the request.
   *
   * All four required fields are checked for a NON-EMPTY string, not merely
   * for `typeof === 'string'`. `''` is the shape an unresolved intrinsic or a
   * `Fn::Sub` over a missing value most often collapses into, and CloudFront
   * rejects it just as surely as it rejects an absent field — so letting it
   * through would defeat the whole point of (a): the user would get AWS's
   * `InvalidArgument` instead of a message naming the field cdkd could see
   * was blank. The three type/behavior fields are additionally CFn enums
   * (`s3` / `mediastore` / `lambda` / `mediapackagev2`; `always` / `never` /
   * `no-override`; `sigv4`), for which the empty string is never a member.
   * `Description` is deliberately not in this set — it is genuinely optional
   * and `''` is a legitimate value that clears it.
   */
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

  /**
   * Shared region guard for the two delete-path not-found branches: a
   * `*NotFound` may only be treated as idempotent success when the client's
   * region matches the region the resource was recorded in.
   */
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
