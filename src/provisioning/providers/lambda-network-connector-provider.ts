import {
  LambdaCoreClient,
  CreateNetworkConnectorCommand,
  GetNetworkConnectorCommand,
  UpdateNetworkConnectorCommand,
  DeleteNetworkConnectorCommand,
  ResourceNotFoundException,
  type CreateNetworkConnectorRequest,
  type GetNetworkConnectorResponse,
  type NetworkProtocol,
  type ComputeResourceType,
  type ElasticIpConfiguration,
  type ElasticIpType,
} from '@aws-sdk/client-lambda-core';
import { readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion, isResourceNotFound } from './orphan-absence-ids.js';
import {
  LambdaClient,
  TagResourceCommand,
  UntagResourceCommand,
  ListTagsCommand,
  ResourceNotFoundException as LambdaResourceNotFoundException,
} from '@aws-sdk/client-lambda';
import { randomUUID } from 'node:crypto';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { normalizeAwsTagsToCfn } from '../import-helpers.js';
import { logicalIdShown } from '../composite-id.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource } from '../created-resource-sink.js';
import { definedAttributes } from '../attribute-map.js';
import { generatedNameFor } from '../resource-name.js';
import {
  planTagDiff,
  tagPlanWarning,
  refuseMalformedDesiredTags,
  DBPROXY_TAG_OPTIONS,
  DBPROXY_TAGS_WHAT,
} from '../tag-list.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  UpdateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { isPlainRecord, sleep } from './lambda-web-function-arns.js';
import { acquireIdempotencyToken } from './idempotency-token.js';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
} from '../../deployment/retryable-errors.js';
import { describeAwsFailure, describeAwsStatusReason } from '../../utils/aws-failure-text.js';

/** One poll a second: the connector settles in minutes, and a quick read costs nothing. */
const POLL_INTERVAL_MS = 1000;
/** Twenty minutes: measured creates take about 4. */
const MAX_POLL_ATTEMPTS = 1200;

/**
 * AWS Lambda Network Connector Provider (go-to-k/cdkd#4928)
 *
 * Implements `AWS::Lambda::NetworkConnector` through the dedicated Lambda Core
 * service SDK (`@aws-sdk/client-lambda-core`). A connector is the VPC egress
 * path Lambda Web Functions and MicroVM images share.
 *
 * **Create waits for `ACTIVE` in every mode.** AWS refuses a web function
 * revision naming a connector still `PENDING`, so returning early would only
 * fail the next resource (docs/cli-deploy-waits.md). Measured: about 254 s
 * from the create call; the direct poll notices `ACTIVE` within a second,
 * where Cloud Control reported it about 3 s later and cdkd's backoff on that
 * report added more. The delete settles in about 3 s, against 12.6 s through
 * Cloud Control.
 *
 * **Physical id is the connector ARN** (`primaryIdentifier` =
 * `/properties/Arn`), the id Cloud Control records too.
 *
 * **The create is idempotent.** `CreateNetworkConnector` takes a
 * `ClientToken`, and a resend with the same token returns the same connector
 * (measured). The token is memoised per logical id for the deploy
 * (`acquireIdempotencyToken`), so neither the SDK's retries nor the engine's
 * re-run of a create whose response was lost makes a second one. A connector
 * `Name` is unique per account and region: a create that collides fails with
 * the service's conflict and nothing is adopted.
 *
 * **Tags go through Lambda's tagging API** (`TagResource` / `UntagResource` /
 * `ListTags` on the connector ARN), which is where the Cloud Control handler
 * sends them; Lambda Core has no tagging calls.
 *
 * **`ElasticIpConfiguration` is sent on create and update (#6567).** Measured:
 * `ServiceManaged` can be set in place, and the update takes about 4 minutes;
 * the operator role needs the EC2 Elastic IP permissions, or AWS refuses the
 * call. An update that OMITS the member keeps the live value, so a template
 * that removes it sends `{ Type: 'None' }` instead (see
 * {@link elasticIpForUpdate}). A connector that never had one reads back
 * without the member. One that was reset reads back `{ Type: 'None' }`, so
 * drift treats that the same as absent.
 */
export class LambdaNetworkConnectorProvider implements ResourceProvider {
  private client: LambdaCoreClient;
  private lambda: LambdaClient;
  private logger = getLogger().child('LambdaNetworkConnectorProvider');

  constructor() {
    const clients = getAwsClients();
    this.client = clients.lambdaCore;
    this.lambda = clients.lambda;
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    ['AWS::Lambda::NetworkConnector', new Set(['Name', 'Configuration', 'OperatorRole', 'Tags'])],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>([
    [
      'AWS::Lambda::NetworkConnector',
      new Map([
        ['Arn', 'AWS-managed read-only attribute (primaryIdentifier / physical id)'],
        ['State', 'AWS-managed read-only attribute'],
        ['LatestVersionArn', 'AWS-managed read-only attribute'],
        ['LatestVersion', 'AWS-managed read-only attribute'],
      ]),
    ],
  ]);

  getMinResourceTimeoutMs(): number {
    return MAX_POLL_ATTEMPTS * POLL_INTERVAL_MS;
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
   * the `CreateNetworkConnector` request without its `ClientToken`.
   */
  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Omit<CreateNetworkConnectorRequest, 'ClientToken'> {
    // The CFn schema makes a tag's Value optional (nestedRequired.Tags is
    // ["Key"]); an omitted Value is sent as '' like the RDS DBProxy providers.
    const tagList = refuseMalformedDesiredTags(
      properties['Tags'],
      resourceType,
      logicalId,
      undefined,
      'Tags',
      DBPROXY_TAGS_WHAT,
      DBPROXY_TAG_OPTIONS
    );
    const name =
      typeof properties['Name'] === 'string' && properties['Name'] !== ''
        ? properties['Name']
        : generatedNameFor('AWS::Lambda::NetworkConnector', logicalId);
    const vpc = this.readVpcEgress(properties, logicalId, resourceType, undefined);
    const elasticIp = this.readElasticIp(properties, logicalId, resourceType, undefined, context);
    const input: Omit<CreateNetworkConnectorRequest, 'ClientToken'> = {
      Name: name,
      Configuration: {
        VpcEgressConfiguration: {
          SubnetIds: vpc.SubnetIds,
          SecurityGroupIds: vpc.SecurityGroupIds,
          NetworkProtocol: vpc.NetworkProtocol,
          AssociatedComputeResourceTypes: vpc.AssociatedComputeResourceTypes,
          ...(elasticIp !== undefined ? { ElasticIpConfiguration: elasticIp } : {}),
        },
      },
    };
    const operatorRole = this.readOperatorRole(
      properties,
      logicalId,
      resourceType,
      undefined,
      context
    );
    if (operatorRole !== undefined) input.OperatorRole = operatorRole;
    if (tagList.length > 0) input.Tags = Object.fromEntries(tagList.map((t) => [t.Key, t.Value]));
    return input;
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(safeMsg`Creating Lambda network connector ${logicalId}`);
    const request = this.createPreflight(logicalId, resourceType, properties, context);
    // Memoised per logical id for the deploy, so the engine's own retry of a
    // create whose response was lost resends the SAME token and gets the same
    // connector back, instead of a new token that collides on the Name.
    const createToken = acquireIdempotencyToken({ scope: 'CreateNetworkConnector', logicalId });
    const input: CreateNetworkConnectorRequest = { ...request, ClientToken: createToken.value };

    let createdArn: string | undefined;
    try {
      const response = await this.client.send(new CreateNetworkConnectorCommand(input));
      createdArn = response.Arn;
      if (!createdArn) {
        throw new ProvisioningError(
          `CreateNetworkConnector succeeded but returned no ARN for ${logicalIdShown(logicalId)}`,
          resourceType,
          logicalId
        );
      }
      // go-to-k/cdkd#5511: reported before the settle wait.
      reportCreatedResource(logicalId, resourceType, createdArn);
      const settled = await this.waitForSettled(createdArn, logicalId, 'create');
      createToken.release();
      return { physicalId: createdArn, attributes: buildAttributes(settled) };
    } catch (error) {
      const thrown = this.wrapError('create', logicalId, resourceType, undefined, error);
      // A connector that ended in a terminal state is unusable, and a retry
      // would resend the same token and be handed it back, so the failure is
      // final for this deploy. It is NOT deleted here: a FAILED connector was
      // measured to sit in DELETING for over an hour, so the create would
      // block that long before failing anyway. It is marked for
      // --revert-failed below, as a Cloud Control create would leave it.
      if (error instanceof TerminalConnectorStateError) markNonRetryable(thrown);
      // The connector exists once CreateNetworkConnector returned its ARN;
      // name it for --revert-failed (go-to-k/cdkd#4583).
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
    // `Name` is create-only (the committed create-only snapshot), so a change
    // is a replacement and never reaches here; UpdateNetworkConnector takes no
    // name either.
    // go-to-k/cdkd#2613: refuse a wrong-region client before any write.
    assertRegionMatch(
      context?.expectedRegion ? await this.client.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    refuseMalformedDesiredTags(
      properties['Tags'],
      resourceType,
      logicalId,
      physicalId,
      'Tags',
      DBPROXY_TAGS_WHAT,
      DBPROXY_TAG_OPTIONS
    );
    // Refused before any write: the block is the whole connector.
    const vpc = this.readVpcEgress(properties, logicalId, resourceType, physicalId);
    const elasticIp = elasticIpForUpdate(
      this.readElasticIp(properties, logicalId, resourceType, physicalId, context),
      properties,
      previousProperties
    );
    const updateRole = this.readOperatorRole(
      properties,
      logicalId,
      resourceType,
      physicalId,
      context
    );
    // UpdateNetworkConnector has no way to say "no role": an omitted
    // OperatorRole is simply not sent, so a template that drops it would deploy
    // "successfully" with the old role still attached. Refused on the template
    // path; a state-borne bag leaves the live role as it is.
    if (
      typeof previousProperties['OperatorRole'] === 'string' &&
      properties['OperatorRole'] === undefined &&
      context?.replayingState !== true &&
      context?.desiredFromAwsReadback !== true
    ) {
      throw new ProvisioningError(
        `OperatorRole cannot be removed in place for Lambda network connector ${logicalIdShown(logicalId)}: ` +
          'cdkd sends no role when the template declares none, so the current one would stay attached. ' +
          'Set it to another role, or replace the connector (change its Name).',
        resourceType,
        logicalId,
        physicalId
      );
    }
    try {
      const configChanged =
        JSON.stringify(properties['Configuration']) !==
          JSON.stringify(previousProperties['Configuration']) ||
        properties['OperatorRole'] !== previousProperties['OperatorRole'];
      // Tags first, before a configuration update puts the connector in
      // InProgress (the MicroVM image provider's order).
      await this.reconcileTags(
        physicalId,
        resourceType,
        logicalId,
        properties['Tags'],
        previousProperties['Tags']
      );
      if (configChanged) {
        await this.client.send(
          new UpdateNetworkConnectorCommand({
            Identifier: physicalId,
            Configuration: {
              VpcEgressConfiguration: {
                SubnetIds: vpc.SubnetIds,
                SecurityGroupIds: vpc.SecurityGroupIds,
                NetworkProtocol: vpc.NetworkProtocol,
                AssociatedComputeResourceTypes: vpc.AssociatedComputeResourceTypes,
                ...(elasticIp !== undefined ? { ElasticIpConfiguration: elasticIp } : {}),
              },
            },
            ...(updateRole !== undefined ? { OperatorRole: updateRole } : {}),
            ClientToken: randomUUID(),
          })
        );
      }
      const settled = configChanged
        ? await this.waitForSettled(physicalId, logicalId, 'update')
        : await this.client.send(new GetNetworkConnectorCommand({ Identifier: physicalId }));
      return { physicalId, wasReplaced: false, attributes: buildAttributes(settled) };
    } catch (error) {
      throw this.wrapError('update', logicalId, resourceType, physicalId, error);
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(safeMsg`Deleting Lambda network connector ${logicalId}`);
    try {
      try {
        await this.client.send(new DeleteNetworkConnectorCommand({ Identifier: physicalId }));
      } catch (error) {
        if (error instanceof ResourceNotFoundException) {
          assertRegionMatch(
            await this.client.config.region(),
            context?.expectedRegion,
            resourceType,
            logicalId,
            physicalId
          );
          this.logger.debug(
            safeMsg`Lambda network connector ${logicalId} does not exist, skipping deletion`
          );
          return;
        }
        throw error;
      }
      await this.waitForGone(physicalId, logicalId);
    } catch (error) {
      throw this.wrapError('delete', logicalId, resourceType, physicalId, error);
    }
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'Arn') return physicalId;
    const resp = await this.client.send(new GetNetworkConnectorCommand({ Identifier: physicalId }));
    return buildAttributes(resp)[attributeName];
  }

  /**
   * Adopt an existing connector: the `--resource` override (an ARN or a name,
   * both of which `GetNetworkConnector` takes), else the template's `Name`.
   * A connector with a generated name is found only by override.
   */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const props = input.properties ?? {};
    const identifier =
      input.knownPhysicalId ?? (typeof props['Name'] === 'string' ? props['Name'] : undefined);
    if (!identifier) return null;
    try {
      const resp = await this.client.send(
        new GetNetworkConnectorCommand({ Identifier: identifier })
      );
      if (!resp.Arn) return null;
      return { physicalId: resp.Arn, attributes: buildAttributes(resp) };
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return null;
      throw error;
    }
  }

  /** go-to-k/cdkd#7977: whether no connector has the ARN `physicalId` (a deleting one is still there). */
  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::Lambda::NetworkConnector') return undefined;
    if (!arnInRegion(physicalId, 'lambda', context.expectedRegion, /^network-connector:[^:/]+$/)) {
      return undefined;
    }
    const probe = async (): Promise<boolean | undefined> => {
      const resp = await this.client.send(
        new GetNetworkConnectorCommand({ Identifier: physicalId })
      );
      return resp.Arn === physicalId ? false : undefined;
    };
    return readAbsenceInRegion(this.client, context.expectedRegion, probe, isResourceNotFound);
  }

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return NETWORK_CONNECTOR_READBACK_KEYS;
  }

  /** Read the live connector for `cdkd drift`, in the CFn shape. */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    let resp: GetNetworkConnectorResponse;
    try {
      resp = await this.client.send(new GetNetworkConnectorCommand({ Identifier: physicalId }));
    } catch (error) {
      if (error instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw error;
    }
    const result: Record<string, unknown> = {};
    if (resp.Name !== undefined) result['Name'] = resp.Name;
    if (resp.OperatorRole !== undefined) result['OperatorRole'] = resp.OperatorRole;
    const vpc =
      resp.Configuration && 'VpcEgressConfiguration' in resp.Configuration
        ? resp.Configuration.VpcEgressConfiguration
        : undefined;
    if (vpc) {
      const VpcEgressConfiguration: Record<string, unknown> = {};
      if (vpc.SubnetIds !== undefined) VpcEgressConfiguration['SubnetIds'] = [...vpc.SubnetIds];
      if (vpc.SecurityGroupIds !== undefined) {
        VpcEgressConfiguration['SecurityGroupIds'] = [...vpc.SecurityGroupIds];
      }
      if (vpc.NetworkProtocol !== undefined) {
        VpcEgressConfiguration['NetworkProtocol'] = vpc.NetworkProtocol;
      }
      if (vpc.AssociatedComputeResourceTypes !== undefined) {
        VpcEgressConfiguration['AssociatedComputeResourceTypes'] = [
          ...vpc.AssociatedComputeResourceTypes,
        ];
      }
      if (vpc.ElasticIpConfiguration?.Type !== undefined) {
        VpcEgressConfiguration['ElasticIpConfiguration'] = {
          Type: vpc.ElasticIpConfiguration.Type,
        };
      }
      result['Configuration'] = { VpcEgressConfiguration };
    }
    let tags;
    try {
      tags = await this.lambda.send(new ListTagsCommand({ Resource: physicalId }));
    } catch (error) {
      // The connector vanished between the two reads.
      if (error instanceof LambdaResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw error;
    }
    result['Tags'] = normalizeAwsTagsToCfn(tags.Tags);
    return result;
  }

  /** The list members AWS may return in any order. */
  getDriftUnorderedPaths(): string[] {
    return [
      'Configuration.VpcEgressConfiguration.SubnetIds',
      'Configuration.VpcEgressConfiguration.SecurityGroupIds',
      'Configuration.VpcEgressConfiguration.AssociatedComputeResourceTypes',
    ];
  }

  /**
   * A connector reset to `{ Type: 'None' }` reads back with it, while one that
   * never had the member reads back without it (measured): the two are the
   * same live state. A `None` is dropped only when the OTHER side lacks the
   * member, so a declared `None` against a live `ServiceManaged` still drifts
   * (a dropped baseline `None` would leave nothing for a baseline-key walk to
   * compare).
   */
  async canonicalizeDriftPair(
    _resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    const b = declaredElasticIp(baseline);
    const a = declaredElasticIp(aws);
    if (isNoneElasticIp(b) && a === undefined) return { baseline: withoutElasticIp(baseline), aws };
    if (isNoneElasticIp(a) && b === undefined) return { baseline, aws: withoutElasticIp(aws) };
    return { baseline, aws };
  }

  // -- helpers -------------------------------------------------------------

  /**
   * `Configuration.VpcEgressConfiguration`'s members, validated. The block
   * is required by the schema, so a missing or malformed block is refused on
   * every path: it is the whole connector, and no default is safe.
   */
  private readVpcEgress(
    properties: Record<string, unknown>,
    logicalId: string,
    resourceType: string,
    physicalId: string | undefined
  ): VpcEgressParts {
    const fail = (message: string): never => {
      throw new ProvisioningError(
        `${message} for Lambda network connector ${logicalIdShown(logicalId)}`,
        resourceType,
        logicalId,
        physicalId
      );
    };
    const config = properties['Configuration'];
    const vpc = isPlainRecord(config) ? config['VpcEgressConfiguration'] : undefined;
    if (!isPlainRecord(vpc)) return fail('Configuration.VpcEgressConfiguration must be an object');
    const strings = (key: string): string[] | undefined => {
      const value = vpc[key];
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
        return fail(`Configuration.VpcEgressConfiguration.${key} must be a list of strings`);
      }
      return [...(value as string[])];
    };
    const subnetIds = strings('SubnetIds');
    const securityGroupIds = strings('SecurityGroupIds');
    const types = strings('AssociatedComputeResourceTypes');
    const protocol = vpc['NetworkProtocol'];
    if (protocol !== undefined && typeof protocol !== 'string') {
      fail('Configuration.VpcEgressConfiguration.NetworkProtocol must be a string');
    }
    return {
      SubnetIds: subnetIds,
      SecurityGroupIds: securityGroupIds,
      NetworkProtocol: typeof protocol === 'string' ? (protocol as NetworkProtocol) : undefined,
      AssociatedComputeResourceTypes: types as ComputeResourceType[] | undefined,
    };
  }

  /**
   * `Configuration.VpcEgressConfiguration.ElasticIpConfiguration`, or
   * `undefined` when absent. A declared value that is not an object whose
   * `Type` is `None` or `ServiceManaged` is refused on a template path, and
   * omitted with a warning on a state-borne bag, like {@link readOperatorRole}.
   */
  private readElasticIp(
    properties: Record<string, unknown>,
    logicalId: string,
    resourceType: string,
    physicalId: string | undefined,
    context?: CreateContext | UpdateContext
  ): ElasticIpConfiguration | undefined {
    const eip = declaredElasticIp(properties);
    if (eip === undefined) return undefined;
    // An unknown Type is refused here too: on an update the tags are written
    // before the configuration call, so AWS's own refusal would land after them.
    if (
      isPlainRecord(eip) &&
      typeof eip['Type'] === 'string' &&
      ELASTIC_IP_TYPES.has(eip['Type'])
    ) {
      return { Type: eip['Type'] as ElasticIpType };
    }
    const message =
      `Configuration.VpcEgressConfiguration.${ELASTIC_IP_KEY} must be an object whose Type is ` +
      `${[...ELASTIC_IP_TYPES].join(' or ')} for Lambda network connector ${logicalIdShown(logicalId)}`;
    const stateBorne =
      context?.replayingState === true ||
      (context !== undefined &&
        'desiredFromAwsReadback' in context &&
        context.desiredFromAwsReadback === true);
    if (stateBorne) {
      this.logger.warn(safeMsg`${message}; omitting it while applying a state-borne bag`);
      return undefined;
    }
    throw new ProvisioningError(message, resourceType, logicalId, physicalId);
  }

  /**
   * `OperatorRole`, or `undefined` when absent. A declared non-string is
   * refused on a template path (sending none would leave the connector without
   * the role the template names) and omitted with a warning on a state-borne bag.
   */
  private readOperatorRole(
    properties: Record<string, unknown>,
    logicalId: string,
    resourceType: string,
    physicalId: string | undefined,
    context?: CreateContext | UpdateContext
  ): string | undefined {
    const role = properties['OperatorRole'];
    if (role === undefined || typeof role === 'string') return role;
    const message = `OperatorRole must be a string for Lambda network connector ${logicalIdShown(logicalId)}`;
    const stateBorne =
      context?.replayingState === true ||
      (context !== undefined &&
        'desiredFromAwsReadback' in context &&
        context.desiredFromAwsReadback === true);
    if (stateBorne) {
      this.logger.warn(safeMsg`${message}; omitting it while applying a state-borne bag`);
      return undefined;
    }
    throw new ProvisioningError(message, resourceType, logicalId, physicalId);
  }

  private async reconcileTags(
    physicalId: string,
    resourceType: string,
    logicalId: string,
    newTags: unknown,
    oldTags: unknown
  ): Promise<void> {
    const plan = planTagDiff(oldTags, newTags, DBPROXY_TAG_OPTIONS);
    const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
    if (tagWarning !== undefined) this.logger.warn(tagWarning);
    if (plan.remove.length > 0) {
      await this.lambda.send(
        new UntagResourceCommand({ Resource: physicalId, TagKeys: plan.remove })
      );
    }
    const toAdd: Record<string, string> = Object.fromEntries(plan.set);
    if (Object.keys(toAdd).length > 0) {
      await this.lambda.send(new TagResourceCommand({ Resource: physicalId, Tags: toAdd }));
    }
  }

  /**
   * Poll until the connector is `ACTIVE` with no update in progress. `FAILED`
   * (create) or a `Failed` last update is terminal and names AWS's reason.
   */
  private async waitForSettled(
    arn: string,
    logicalId: string,
    operation: 'create' | 'update'
  ): Promise<GetNetworkConnectorResponse> {
    for (let attempt = 1; attempt <= MAX_POLL_ATTEMPTS; attempt++) {
      const resp = await this.client.send(new GetNetworkConnectorCommand({ Identifier: arn }));
      // None of these can turn ACTIVE again: fail now with AWS's reason rather
      // than at the 20-minute cap. DELETING / DELETE_FAILED mean the connector
      // was deleted out of band; INACTIVE is not ACTIVE either.
      if (
        resp.State === 'FAILED' ||
        resp.State === 'DELETING' ||
        resp.State === 'DELETE_FAILED' ||
        resp.State === 'INACTIVE'
      ) {
        throw this.wrapStatusReasonError(
          `Lambda network connector ${logicalIdShown(logicalId)} entered ${resp.State}`,
          { code: resp.StateReasonCode, message: resp.StateReason },
          (message, options) => new TerminalConnectorStateError(message, options)
        );
      }
      if (operation === 'update' && resp.LastUpdateStatus === 'Failed') {
        throw this.wrapStatusReasonError(
          `Lambda network connector ${logicalIdShown(logicalId)} update failed`,
          { code: resp.LastUpdateStatusReasonCode, message: resp.LastUpdateStatusReason },
          (message, options) => new Error(message, options)
        );
      }
      if (resp.State === 'ACTIVE' && resp.LastUpdateStatus !== 'InProgress') return resp;
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error(
      `Lambda network connector ${logicalIdShown(logicalId)} did not finish ${operation} within ` +
        `${(MAX_POLL_ATTEMPTS * POLL_INTERVAL_MS) / 1000}s.`
    );
  }

  private async waitForGone(arn: string, logicalId: string): Promise<void> {
    for (let attempt = 1; attempt <= MAX_POLL_ATTEMPTS; attempt++) {
      let resp: GetNetworkConnectorResponse;
      try {
        resp = await this.client.send(new GetNetworkConnectorCommand({ Identifier: arn }));
      } catch (error) {
        if (error instanceof ResourceNotFoundException) return;
        throw error;
      }
      if (resp.State === 'DELETE_FAILED') {
        throw this.wrapStatusReasonError(
          `Lambda network connector ${logicalIdShown(logicalId)} entered DELETE_FAILED`,
          { code: resp.StateReasonCode, message: resp.StateReason },
          (message, options) => new Error(message, options)
        );
      }
      await sleep(POLL_INTERVAL_MS);
    }
    throw new Error(
      `Lambda network connector ${logicalIdShown(logicalId)} was not fully deleted within ` +
        `${(MAX_POLL_ATTEMPTS * POLL_INTERVAL_MS) / 1000}s.`
    );
  }

  /**
   * A wait's terminal-state error naming AWS's status reason (issue #2319).
   * The reason is AWS-worded and the thrown text is persisted to
   * `deployments/{runId}.jsonl`, so the message carries the reason's machine
   * code plus the `--verbose` pointer; AWS's text goes to `debug` and rides on
   * a `cause` stamped `markRedactedCause`, so the retry classifiers still read
   * it. With no reason text, `describeAwsStatusReason` names the code
   * (go-to-k/cdkd#8094), or `no reason given`, unredacted.
   */
  private wrapStatusReasonError(
    prefix: string,
    reason: { code?: string | undefined; message?: string | undefined },
    build: (message: string, options?: ErrorOptions) => Error
  ): Error {
    const text = describeAwsStatusReason(reason, 'no reason given');
    if (!text.redacted) return build(`${prefix}: ${text.detail}`);
    this.logger.debug(safeMsg`${prefix}: ${text.detail}`);
    return markRedactedCause(
      build(`${prefix}: ${text.summary}`, { cause: new Error(text.detail) })
    );
  }

  /**
   * The `ProvisioningError` a failed operation throws (issue #2319). Its
   * message is persisted to `deployments/{runId}.jsonl`, and an AWS
   * `AccessDeniedException` names the caller's assumed-role ARN, so an
   * AWS-authored failure is named by its class plus the `--verbose` pointer:
   * AWS's own text goes to `debug`, the original error stays the `cause`, and
   * the wrap is stamped `markRedactedCause` so the retry classifiers read the
   * withheld text on that chain. An "already exists" is restated
   * ({@link relayedNameCollision}). cdkd-authored text passes through.
   */
  private wrapError(
    operation: string,
    logicalId: string,
    resourceType: string,
    physicalId: string | undefined,
    error: unknown
  ): ProvisioningError {
    if (error instanceof ProvisioningError) return error;
    const cause = error instanceof Error ? error : undefined;
    const build = (text: string): ProvisioningError =>
      new ProvisioningError(
        `Failed to ${operation} Lambda network connector ${logicalIdShown(logicalId)}: ${text}`,
        resourceType,
        logicalId,
        physicalId,
        cause
      );
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error) || !failure.redacted) return build(failure.detail);
    this.logger.debug(build(failure.detail).message);
    return markRedactedCause(build(`${failure.summary}${relayedNameCollision(failure.detail)}`));
  }
}

const ELASTIC_IP_KEY = 'ElasticIpConfiguration';

/** The `Type` values `ElasticIpType` admits; anything else AWS refuses. */
const ELASTIC_IP_TYPES: ReadonlySet<string> = new Set<ElasticIpType>(['None', 'ServiceManaged']);

/** The declared `ElasticIpConfiguration`, or `undefined` when the template omits it. */
function declaredElasticIp(properties: Record<string, unknown>): unknown {
  const config = properties['Configuration'];
  const vpc = isPlainRecord(config) ? config['VpcEgressConfiguration'] : undefined;
  return isPlainRecord(vpc) ? vpc[ELASTIC_IP_KEY] : undefined;
}

function isNoneElasticIp(value: unknown): boolean {
  return isPlainRecord(value) && value['Type'] === 'None';
}

/** `properties` without `ElasticIpConfiguration`, copied, the input untouched. */
function withoutElasticIp(properties: Record<string, unknown>): Record<string, unknown> {
  const config = properties['Configuration'] as Record<string, unknown>;
  const vpc = config['VpcEgressConfiguration'] as Record<string, unknown>;
  const { [ELASTIC_IP_KEY]: _dropped, ...rest } = vpc;
  // Computed keys: a named member in a spread-and-patch literal reads to
  // gen-nested-key-coverage as a whole-blob hand-off of that path.
  const [configKey, vpcKey] = ['Configuration', 'VpcEgressConfiguration'];
  return { ...properties, [configKey]: { ...config, [vpcKey]: rest } };
}

/**
 * The `ElasticIpConfiguration` an update sends. `fromDesired` is the validated
 * desired value. When the template omits the member but the previous record
 * declared a value other than `None`, the update sends `{ Type: 'None' }`:
 * measured, an `UpdateNetworkConnector` that omits the member keeps the live
 * `ServiceManaged` value ("No configuration changes detected"), so a template
 * removal would otherwise do nothing. A desired value that was declared but
 * omitted as unusable (a state-borne bag) sends nothing, which leaves the live
 * value as it is.
 */
function elasticIpForUpdate(
  fromDesired: ElasticIpConfiguration | undefined,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>
): ElasticIpConfiguration | undefined {
  if (fromDesired !== undefined || declaredElasticIp(properties) !== undefined) return fromDesired;
  const previous = declaredElasticIp(previousProperties);
  if (previous === undefined) return undefined;
  if (isPlainRecord(previous) && previous['Type'] === 'None') return undefined;
  return { Type: 'None' };
}

/** A wait ended in a state the connector cannot leave for ACTIVE. */
class TerminalConnectorStateError extends Error {}

/** The validated members of `Configuration.VpcEgressConfiguration`; absent stays `undefined`. */
interface VpcEgressParts {
  SubnetIds: string[] | undefined;
  SecurityGroupIds: string[] | undefined;
  NetworkProtocol: NetworkProtocol | undefined;
  AssociatedComputeResourceTypes: ComputeResourceType[] | undefined;
}

function buildAttributes(resp: GetNetworkConnectorResponse): Record<string, unknown> {
  return definedAttributes({
    Arn: resp.Arn,
    State: resp.State,
    LatestVersionArn: resp.LatestVersionArn,
    // Measured: GetNetworkConnector returns LatestVersionArn but no
    // LatestVersion, so the number is read off the ARN's `:<version>` suffix.
    LatestVersion: resp.LatestVersion ?? versionOfArn(resp.LatestVersionArn),
  });
}

/** The version number a qualified connector ARN ends with, or `undefined`. */
function versionOfArn(arn: string | undefined): number | undefined {
  const match = arn === undefined ? null : /:network-connector:[^:]+:(\d+)$/.exec(arn);
  return match ? Number(match[1]) : undefined;
}

/** go-to-k/cdkd#8234: top-level keys readCurrentState reports whenever set. */
const NETWORK_CONNECTOR_READBACK_KEYS = ['Configuration', 'Name', 'OperatorRole', 'Tags'] as const;
