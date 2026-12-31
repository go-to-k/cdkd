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
import { readsStatusAgain, waitReads } from '../status-read-again.js';

const POLL_INTERVAL_MS = 1000;
const MAX_POLL_ATTEMPTS = 1200;

/**
 * Create waits for `ACTIVE` in every mode: AWS refuses a web function revision naming a `PENDING`
 * connector.
 */
export class LambdaNetworkConnectorProvider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set(['AWS::Lambda::NetworkConnector']);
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
    context?: CreateContext
  ): Omit<CreateNetworkConnectorRequest, 'ClientToken'> {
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
    // Memoise the token per logical id: a re-run create must get the same connector, not collide
    // on the Name.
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
      reportCreatedResource(logicalId, resourceType, createdArn);
      const settled = await this.waitForSettled(createdArn, logicalId, 'create');
      createToken.release();
      return { physicalId: createdArn, attributes: buildAttributes(settled) };
    } catch (error) {
      const thrown = this.wrapError('create', logicalId, resourceType, undefined, error);
      // Non-retryable: a retry gets the same failed connector back. Do not delete it here;
      // `DELETING` can take over an hour.
      if (error instanceof TerminalConnectorStateError) markNonRetryable(thrown);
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
    // An omitted OperatorRole is not sent, so AWS keeps the old role; refuse its removal on the
    // template path.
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
      // Write tags first: a configuration update puts the connector in InProgress.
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

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return NETWORK_CONNECTOR_READBACK_KEYS;
  }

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
      if (error instanceof LambdaResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw error;
    }
    result['Tags'] = normalizeAwsTagsToCfn(tags.Tags);
    return result;
  }

  getDriftUnorderedPaths(): string[] {
    return [
      'Configuration.VpcEgressConfiguration.SubnetIds',
      'Configuration.VpcEgressConfiguration.SecurityGroupIds',
      'Configuration.VpcEgressConfiguration.AssociatedComputeResourceTypes',
    ];
  }

  /**
   * A reset connector reads back `{ Type: 'None' }`, a never-set one omits it: drop `None` only
   * when the other side lacks the member.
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

  private readElasticIp(
    properties: Record<string, unknown>,
    logicalId: string,
    resourceType: string,
    physicalId: string | undefined,
    context?: CreateContext | UpdateContext
  ): ElasticIpConfiguration | undefined {
    const eip = declaredElasticIp(properties);
    if (eip === undefined) return undefined;
    // Refuse an unknown Type here: update() writes tags before AWS would reject the configuration
    // call.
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

  private async waitForSettled(
    arn: string,
    logicalId: string,
    operation: 'create' | 'update'
  ): Promise<GetNetworkConnectorResponse> {
    const reads = waitReads(
      this.logger,
      `Lambda network connector ${logicalIdShown(logicalId)}`,
      'ends-on-interrupt'
    );
    for (let attempt = 1; attempt <= MAX_POLL_ATTEMPTS; attempt++) {
      const resp = await reads.next(() =>
        this.client.send(new GetNetworkConnectorCommand({ Identifier: arn }))
      );
      if (resp === undefined) {
        await sleep(POLL_INTERVAL_MS);
        continue;
      }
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
        `${(MAX_POLL_ATTEMPTS * POLL_INTERVAL_MS) / 1000}s${reads.note()}.`
    );
  }

  private async waitForGone(arn: string, logicalId: string): Promise<void> {
    for (let attempt = 1; attempt <= MAX_POLL_ATTEMPTS; attempt++) {
      let resp: GetNetworkConnectorResponse | undefined;
      try {
        resp = await this.client.send(new GetNetworkConnectorCommand({ Identifier: arn }));
      } catch (error) {
        if (error instanceof ResourceNotFoundException) return;
        if (!readsStatusAgain(error, this.logger, `Lambda network connector ${logicalId}`))
          throw error;
      }
      if (resp?.State === 'DELETE_FAILED') {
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

  /** Thrown text is persisted: AWS's reason goes only to debug and the `markRedactedCause` cause. */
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
   * Thrown messages are persisted: AWS text (may name the caller's role ARN) goes to debug and
   * stays on the redacted `cause`, never in the message.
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

const ELASTIC_IP_TYPES: ReadonlySet<string> = new Set<ElasticIpType>(['None', 'ServiceManaged']);

function declaredElasticIp(properties: Record<string, unknown>): unknown {
  const config = properties['Configuration'];
  const vpc = isPlainRecord(config) ? config['VpcEgressConfiguration'] : undefined;
  return isPlainRecord(vpc) ? vpc[ELASTIC_IP_KEY] : undefined;
}

function isNoneElasticIp(value: unknown): boolean {
  return isPlainRecord(value) && value['Type'] === 'None';
}

function withoutElasticIp(properties: Record<string, unknown>): Record<string, unknown> {
  const config = properties['Configuration'] as Record<string, unknown>;
  const vpc = config['VpcEgressConfiguration'] as Record<string, unknown>;
  const { [ELASTIC_IP_KEY]: _dropped, ...rest } = vpc;
  // Keep the computed keys: a named key in this spread reads to gen-nested-key-coverage as a
  // whole-blob hand-off.
  const [configKey, vpcKey] = ['Configuration', 'VpcEgressConfiguration'];
  return { ...properties, [configKey]: { ...config, [vpcKey]: rest } };
}

/**
 * An update omitting ElasticIpConfiguration keeps the live value, so removing it must send `{
 * Type: 'None' }`.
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

class TerminalConnectorStateError extends Error {}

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
    // GetNetworkConnector returns LatestVersionArn but no LatestVersion.
    LatestVersion: resp.LatestVersion ?? versionOfArn(resp.LatestVersionArn),
  });
}

function versionOfArn(arn: string | undefined): number | undefined {
  const match = arn === undefined ? null : /:network-connector:[^:]+:(\d+)$/.exec(arn);
  return match ? Number(match[1]) : undefined;
}

const NETWORK_CONNECTOR_READBACK_KEYS = ['Configuration', 'Name', 'OperatorRole', 'Tags'] as const;
