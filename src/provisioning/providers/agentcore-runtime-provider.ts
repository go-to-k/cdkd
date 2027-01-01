import {
  BedrockAgentCoreControlClient,
  CreateAgentRuntimeCommand,
  UpdateAgentRuntimeCommand,
  DeleteAgentRuntimeCommand,
  GetAgentRuntimeCommand,
  TagResourceCommand,
  UntagResourceCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { markNotGone } from '../not-gone.js';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { pascalToCamelCaseKeys, camelToPascalCaseKeys } from './agentcore-case-convert.js';
import { refuseEmptyRuntimeStructs, runtimeBagSource } from './agentcore-runtime/empty-structs.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { CdkdError, ProvisioningError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { definedAttributes } from '../attribute-map.js';
import {
  isAuxiliaryFailure,
  markAuxiliaryFailure,
  markCreatedBeforeFailure,
} from '../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../created-resource-sink.js';
import { isInterruptedWaitError } from '../interrupt-watch.js';
import { planTagDiff, tagMapAsList, tagPlanWarning } from '../tag-list.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../types/resource.js';
import {
  CFN_MAP_KEYS,
  SDK_MAP_KEYS,
  desiredRuntimeTags,
  isUserTagKey,
} from './agentcore-runtime/shared.js';
import { createPreflight } from './agentcore-runtime/create-preflight.js';
import {
  reconcileCreateTags,
  sendCreateTagCallWithRetry,
} from './agentcore-runtime/create-tags.js';
import { readCurrentState, importImpl } from './agentcore-runtime/read-state.js';
import {
  keptIdempotentRuntimeNote,
  retireFailedRuntimeCreate,
  waitForRuntimeReady,
  runtimeReadsAsGone,
  waitForRuntimeGoneAfterDelete,
  waitForRuntimeSettledBeforeDelete,
  type RuntimeWaitDeps,
} from './agentcore-runtime/wait.js';
import { abortableSleep, deferReadiness } from '../deferred-readiness.js';
import { continueAfterDeadline, deadlineSleep } from '../../deployment/resource-deadline.js';

export { CREATE_TAG_RETRY_DELAYS_MS } from './agentcore-runtime/create-tags.js';

function isNonEmptyObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0
  );
}

const RUNTIME_READBACK_KEYS = [
  'AgentRuntimeArtifact',
  'AgentRuntimeName',
  'AuthorizerConfiguration',
  'CapacityProviderConfiguration',
  'CpuConfigurations',
  'Description',
  'EnvironmentVariables',
  'FilesystemConfigurations',
  'HooksConfiguration',
  'LifecycleConfiguration',
  'NetworkConfiguration',
  'PlatformVersion',
  'ProtocolConfiguration',
  'RequestHeaderConfiguration',
  'ResourceConfigurations',
  'RoleArn',
  'Tags',
  'WorkloadIdentityTemplateArn',
] as const;

/**
 * UpdateAgentRuntime is a full replace and AWS refuses empty values, so omit `{}` / `[]` / `''`
 * placeholders to clear a field.
 */
function writeSharedRuntimeMembers(
  input: Record<string, unknown>,
  properties: Record<string, unknown>
): void {
  const requestHeaders = properties['RequestHeaderConfiguration'];
  if (isNonEmptyObject(requestHeaders)) {
    input['requestHeaderConfiguration'] = pascalToCamelCaseKeys(requestHeaders, CFN_MAP_KEYS);
  }
  const filesystems = properties['FilesystemConfigurations'];
  if (Array.isArray(filesystems) && filesystems.length > 0) {
    input['filesystemConfigurations'] = pascalToCamelCaseKeys(filesystems, CFN_MAP_KEYS);
  }
  const capacityProvider = properties['CapacityProviderConfiguration'];
  if (isNonEmptyObject(capacityProvider)) {
    input['capacityProviderConfiguration'] = pascalToCamelCaseKeys(capacityProvider, CFN_MAP_KEYS);
  }
  const platformVersion = properties['PlatformVersion'];
  if (platformVersion !== undefined && platformVersion !== null && platformVersion !== '') {
    input['platformVersion'] = platformVersion;
  }
  const hooks = properties['HooksConfiguration'];
  if (isNonEmptyObject(hooks)) {
    input['hooksConfiguration'] = pascalToCamelCaseKeys(hooks, CFN_MAP_KEYS);
  }
  const resources = properties['ResourceConfigurations'];
  if (Array.isArray(resources) && resources.length > 0) {
    input['resourceConfigurations'] = pascalToCamelCaseKeys(resources, CFN_MAP_KEYS);
  }
  // Resend `CpuConfigurations` on every update or AWS may refuse it; omitting
  // `WorkloadIdentityTemplateArn` does NOT clear it.
  const cpus = properties['CpuConfigurations'];
  if (Array.isArray(cpus) && cpus.length > 0) {
    input['cpuConfigurations'] = pascalToCamelCaseKeys(cpus, CFN_MAP_KEYS);
  }
  const workloadTemplate = properties['WorkloadIdentityTemplateArn'];
  if (typeof workloadTemplate === 'string' && workloadTemplate !== '') {
    input['workloadIdentityTemplateArn'] = workloadTemplate;
  }
}

const UNREAD_PATHS = [
  'AuthorizerConfiguration.CustomJWTAuthorizer.PrivateEndpointOverrides',
] as const;

export class AgentCoreRuntimeProvider implements ResourceProvider {
  client: BedrockAgentCoreControlClient;
  logger: ConsoleLogger = getLogger().child('AgentCoreRuntimeProvider');
  protected sleep = (ms: number): Promise<void> => deadlineSleep(ms);

  private waitDeps(): RuntimeWaitDeps {
    return {
      client: this.client,
      sleep: (ms) => this.sleep(ms),
      debug: (message) => this.logger.debug(message),
    };
  }

  /** Under `--no-wait` record no `lastUpdatedAt`: it moves again when the runtime settles. */
  private async settledStatus(
    agentRuntimeId: string,
    logicalId: string,
    resourceType: string,
    operation: 'create' | 'update',
    response: { status?: string | undefined; lastUpdatedAt?: Date | undefined },
    mask: MaskerFn
  ): Promise<{ status?: string | undefined; lastUpdatedAt?: Date | undefined }> {
    if (process.env['CDKD_NO_WAIT'] === 'true') {
      this.logger.debug(
        safeMsg`Skipping the READY wait for BedrockAgentCore Runtime ${logicalId} after ${operation} (CDKD_NO_WAIT=true)`
      );
      deferReadiness(logicalId, resourceType, agentRuntimeId, (signal) =>
        waitForRuntimeReady(
          { ...this.waitDeps(), sleep: (ms) => abortableSleep((d) => this.sleep(d), ms, signal) },
          agentRuntimeId,
          logicalId,
          resourceType,
          operation,
          mask
        )
      );
      return { status: response.status, lastUpdatedAt: undefined };
    }
    const ready = await waitForRuntimeReady(
      this.waitDeps(),
      agentRuntimeId,
      logicalId,
      resourceType,
      operation,
      mask
    );
    return { status: ready.status, lastUpdatedAt: ready.lastUpdatedAt };
  }

  private async sendCreateTagCall<T>(send: () => Promise<T>): Promise<T> {
    return sendCreateTagCallWithRetry(
      send,
      (ms) => this.sleep(ms),
      (m) => this.logger.debug(m)
    );
  }

  /**
   * Thrown messages are persisted: keep AWS text to `cause` and masked debug. `build` runs twice
   * (no side effects) and must pass `error` as `cause`.
   */
  private wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    // A post-create step's "already exists" is not this resource's name collision.
    const relay = isAuxiliaryFailure(error) ? '' : relayedNameCollision(failure.detail);
    const wrapped = build(`${mask(failure.summary)}${relay}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::BedrockAgentCore::Runtime',
      new Set([
        'AgentRuntimeName',
        'RoleArn',
        'AgentRuntimeArtifact',
        'NetworkConfiguration',
        'Description',
        'AuthorizerConfiguration',
        'ProtocolConfiguration',
        'LifecycleConfiguration',
        'EnvironmentVariables',
        'ClientToken',
        'RequestHeaderConfiguration',
        'FilesystemConfigurations',
        'CapacityProviderConfiguration',
        'PlatformVersion',
        'HooksConfiguration',
        'ResourceConfigurations',
        'CpuConfigurations',
        'WorkloadIdentityTemplateArn',
        'Tags',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.client = awsClients.bedrockAgentCoreControl;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    this.logger.debug(`Creating BedrockAgentCore Runtime ${logicalId}`);
    const { agentRuntimeName, roleArn, desiredTags } = createPreflight.call(
      this,
      logicalId,
      resourceType,
      properties,
      context
    );
    let createdRuntimeId: string | undefined;

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const input: Record<string, any> = {
        agentRuntimeName,
        roleArn,
      };

      if (properties['AgentRuntimeArtifact'] !== undefined) {
        input['agentRuntimeArtifact'] = pascalToCamelCaseKeys(
          properties['AgentRuntimeArtifact'],
          CFN_MAP_KEYS
        );
      }
      if (properties['NetworkConfiguration'] !== undefined) {
        input['networkConfiguration'] = pascalToCamelCaseKeys(
          properties['NetworkConfiguration'],
          CFN_MAP_KEYS
        );
      }
      if (properties['Description'] !== undefined) {
        input['description'] = properties['Description'];
      }
      if (properties['AuthorizerConfiguration'] !== undefined) {
        input['authorizerConfiguration'] = pascalToCamelCaseKeys(
          properties['AuthorizerConfiguration'],
          CFN_MAP_KEYS
        );
      }
      if (properties['ProtocolConfiguration'] !== undefined) {
        const proto = properties['ProtocolConfiguration'];
        if (typeof proto === 'string') {
          input['protocolConfiguration'] = { serverProtocol: proto };
        } else {
          input['protocolConfiguration'] = pascalToCamelCaseKeys(proto, CFN_MAP_KEYS);
        }
      }
      // The SDK rejects an empty `{}` LifecycleConfiguration, which a template may carry.
      if (
        properties['LifecycleConfiguration'] !== undefined &&
        typeof properties['LifecycleConfiguration'] === 'object' &&
        properties['LifecycleConfiguration'] !== null &&
        Object.keys(properties['LifecycleConfiguration'] as Record<string, unknown>).length > 0
      ) {
        input['lifecycleConfiguration'] = pascalToCamelCaseKeys(
          properties['LifecycleConfiguration'],
          CFN_MAP_KEYS
        );
      }
      if (properties['EnvironmentVariables'] !== undefined) {
        input['environmentVariables'] = properties['EnvironmentVariables'];
      }
      if (properties['ClientToken'] !== undefined) {
        input['clientToken'] = properties['ClientToken'];
      }
      writeSharedRuntimeMembers(input, properties);
      if (desiredTags.length > 0) {
        input['tags'] = Object.fromEntries(desiredTags.map((t) => [t.Key, t.Value]));
      }

      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      const response = await this.client.send(new CreateAgentRuntimeCommand(input as any));

      const agentRuntimeId = response.agentRuntimeId!;
      const agentRuntimeArn = response.agentRuntimeArn!;
      createdRuntimeId = agentRuntimeId;
      // Report the created resource before the post-create tag check.
      reportCreatedResource(logicalId, resourceType, agentRuntimeId);

      this.logger.debug(`Created BedrockAgentCore Runtime: ${agentRuntimeId} (${agentRuntimeArn})`);

      // Wait for READY before the tag check, so a failing check leaves a runtime the catch can
      // delete.
      const settled = await this.settledStatus(
        agentRuntimeId,
        logicalId,
        resourceType,
        'create',
        response,
        maskerOrIdentity(context?.maskSecrets)
      );

      await reconcileCreateTags(
        {
          client: this.client,
          send: (call) => this.sendCreateTagCall(call),
          debug: (m) => this.logger.debug(m),
        },
        agentRuntimeId,
        agentRuntimeArn,
        desiredTags,
        properties
      );

      return {
        physicalId: agentRuntimeId,
        attributes: this.buildAttributes({ ...response, ...settled }, agentRuntimeName),
      };
    } catch (error) {
      if (createdRuntimeId !== undefined) markAuxiliaryFailure(error, logicalId);
      const mask = maskerOrIdentity(context?.maskSecrets);
      // Do not delete on Ctrl-C, nor under a declared ClientToken: AWS may have returned a runtime
      // another deploy's state holds.
      let survivor: string | undefined;
      const retiredRuntimeId = createdRuntimeId;
      if (retiredRuntimeId !== undefined && !isInterruptedWaitError(error)) {
        const region = await this.client.config.region().catch(() => undefined);
        survivor =
          properties['ClientToken'] !== undefined
            ? keptIdempotentRuntimeNote(retiredRuntimeId, region, mask)
            : await continueAfterDeadline(() =>
                retireFailedRuntimeCreate(this.waitDeps(), retiredRuntimeId, region, mask)
              );
      }
      const cause = error instanceof Error ? error : undefined;
      let thrown: Error;
      if (error instanceof CdkdError) {
        thrown = survivor
          ? new ProvisioningError(
              `${error.message}${survivor}`,
              resourceType,
              logicalId,
              undefined,
              error
            )
          : error;
      } else {
        thrown = this.wrapCaughtError(
          mask,
          error,
          (text) =>
            new ProvisioningError(
              `Failed to create BedrockAgentCore Runtime ${logicalId}: ${text}${survivor ?? ''}`,
              resourceType,
              logicalId,
              undefined,
              cause
            )
        );
      }
      if (createdRuntimeId !== undefined) {
        if (survivor === '') {
          // Stays non-retryable: the runtime may still be DELETING, and a replayed create under
          // the same name would meet it.
          retractCreatedResource(logicalId, resourceType, createdRuntimeId);
          markNonRetryable(thrown);
        } else {
          if (survivor !== undefined) markNonRetryable(thrown);
          markCreatedBeforeFailure(thrown, logicalId, resourceType, createdRuntimeId);
        }
      }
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
    this.logger.debug(`Updating BedrockAgentCore Runtime ${logicalId}: ${physicalId}`);
    // Region check stays before any AWS call and outside the try, so a refusal is not re-labelled
    // as an AWS failure.
    assertRegionMatch(
      context?.expectedRegion ? await this.client.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );

    const roleArn = properties['RoleArn'] as string;
    if (!roleArn) {
      throw new ProvisioningError(
        `RoleArn is required for ${logicalId}`,
        resourceType,
        logicalId,
        physicalId
      );
    }

    desiredRuntimeTags(properties['Tags'], resourceType, logicalId, physicalId);
    refuseEmptyRuntimeStructs(
      properties,
      resourceType,
      logicalId,
      physicalId,
      runtimeBagSource(context),
      (m) => this.logger.warn(m)
    );
    const mask = maskerOrIdentity(context?.maskSecrets);

    try {
      // Full replace: omitting a field clears it, except PlatformVersion and
      // WorkloadIdentityTemplateArn. Never fill an absent field from `previousProperties`.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const input: Record<string, any> = {
        agentRuntimeId: physicalId,
        roleArn,
      };

      if (properties['AgentRuntimeArtifact'] !== undefined) {
        input['agentRuntimeArtifact'] = pascalToCamelCaseKeys(
          properties['AgentRuntimeArtifact'],
          CFN_MAP_KEYS
        );
      }
      if (properties['NetworkConfiguration'] !== undefined) {
        input['networkConfiguration'] = pascalToCamelCaseKeys(
          properties['NetworkConfiguration'],
          CFN_MAP_KEYS
        );
      }
      // `''` is the readback's "no description"; AWS refuses it, and omitting the field clears it.
      if (properties['Description'] !== undefined && properties['Description'] !== '') {
        input['description'] = properties['Description'];
      }
      if (properties['AuthorizerConfiguration'] !== undefined) {
        input['authorizerConfiguration'] = pascalToCamelCaseKeys(
          properties['AuthorizerConfiguration'],
          CFN_MAP_KEYS
        );
      }
      if (properties['ProtocolConfiguration'] !== undefined) {
        const proto = properties['ProtocolConfiguration'];
        if (typeof proto === 'string') {
          input['protocolConfiguration'] = { serverProtocol: proto };
        } else {
          input['protocolConfiguration'] = pascalToCamelCaseKeys(proto, CFN_MAP_KEYS);
        }
      }
      if (
        properties['LifecycleConfiguration'] !== undefined &&
        typeof properties['LifecycleConfiguration'] === 'object' &&
        properties['LifecycleConfiguration'] !== null &&
        Object.keys(properties['LifecycleConfiguration'] as Record<string, unknown>).length > 0
      ) {
        input['lifecycleConfiguration'] = pascalToCamelCaseKeys(
          properties['LifecycleConfiguration'],
          CFN_MAP_KEYS
        );
      }
      if (properties['EnvironmentVariables'] !== undefined) {
        input['environmentVariables'] = properties['EnvironmentVariables'];
      }
      if (properties['ClientToken'] !== undefined) {
        input['clientToken'] = properties['ClientToken'];
      }
      writeSharedRuntimeMembers(input, properties);

      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any
      const response = await this.client.send(new UpdateAgentRuntimeCommand(input as any));

      const agentRuntimeId = response.agentRuntimeId!;

      await this.syncTags(
        logicalId,
        resourceType,
        physicalId,
        response.agentRuntimeArn,
        previousProperties['Tags'],
        properties['Tags'],
        mask
      );

      const settled = await this.settledStatus(
        agentRuntimeId,
        logicalId,
        resourceType,
        'update',
        response,
        mask
      );

      this.logger.debug(`Successfully updated BedrockAgentCore Runtime ${logicalId}`);

      return {
        physicalId: agentRuntimeId,
        wasReplaced: false,
        attributes: this.buildAttributes(
          { ...response, ...settled },
          properties['AgentRuntimeName'] as string
        ),
      };
    } catch (error) {
      if (error instanceof CdkdError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update BedrockAgentCore Runtime ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  private async syncTags(
    logicalId: string,
    resourceType: string,
    physicalId: string,
    responseArn: string | undefined,
    previousTagsRaw: unknown,
    nextTagsRaw: unknown,
    mask: MaskerFn
  ): Promise<void> {
    const plan = planTagDiff(tagMapAsList(previousTagsRaw), tagMapAsList(nextTagsRaw));
    const warning = tagPlanWarning(plan, resourceType, logicalId);
    if (warning !== undefined) this.logger.warn(mask(warning));
    const remove = plan.remove.filter(isUserTagKey);
    const set = Object.fromEntries([...plan.set].filter(([k]) => isUserTagKey(k)));
    if (remove.length === 0 && Object.keys(set).length === 0) return;

    const resourceArn =
      responseArn ??
      (await this.client.send(new GetAgentRuntimeCommand({ agentRuntimeId: physicalId })))
        .agentRuntimeArn;
    if (!resourceArn) {
      throw new ProvisioningError(
        `Cannot apply the Tags change to ${logicalId}: AWS returned no runtime ARN`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    if (remove.length > 0) {
      await this.client.send(new UntagResourceCommand({ resourceArn, tagKeys: remove }));
    }
    if (Object.keys(set).length > 0) {
      await this.client.send(new TagResourceCommand({ resourceArn, tags: set }));
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting BedrockAgentCore Runtime ${logicalId}: ${physicalId}`);

    await waitForRuntimeSettledBeforeDelete(this.waitDeps(), physicalId, logicalId);

    try {
      await this.client.send(
        new DeleteAgentRuntimeCommand({
          agentRuntimeId: physicalId,
        })
      );
    } catch (error) {
      if (
        error instanceof ResourceNotFoundException ||
        (errorNamed(error, 'AccessDeniedException') &&
          (await runtimeReadsAsGone(this.waitDeps(), physicalId)))
      ) {
        const clientRegion = await this.client.config.region();
        assertRegionMatch(
          clientRegion,
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(`Runtime ${physicalId} does not exist, skipping deletion`);
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      const thrown = this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete BedrockAgentCore Runtime ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      // Only the typed not-found above means gone: `NotFound` text in a wrapped message reads as
      // already deleted.
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }

    // The runtime holds its name while DELETING, so wait until it is gone.
    await waitForRuntimeGoneAfterDelete(
      { ...this.waitDeps(), logger: this.logger },
      physicalId,
      logicalId,
      resourceType
    );
    this.logger.debug(`Successfully deleted BedrockAgentCore Runtime ${logicalId}`);
  }

  /**
   * Keys must be the CFn attribute names: `Fn::GetAtt` resolution looks them up in the recorded
   * map.
   */
  buildAttributes(
    response: {
      agentRuntimeArn?: string | undefined;
      agentRuntimeId?: string | undefined;
      agentRuntimeVersion?: string | undefined;
      status?: string | undefined;
      createdAt?: Date | undefined;
      lastUpdatedAt?: Date | undefined;
      workloadIdentityDetails?: unknown;
    },
    agentRuntimeName: string | undefined
  ): Record<string, unknown> {
    const attributes: Record<string, unknown> = definedAttributes({
      AgentRuntimeArn: response.agentRuntimeArn,
      AgentRuntimeId: response.agentRuntimeId,
      AgentRuntimeName: agentRuntimeName,
    });
    if (response.agentRuntimeVersion !== undefined) {
      attributes['AgentRuntimeVersion'] = response.agentRuntimeVersion;
    }
    if (response.status !== undefined) {
      attributes['Status'] = response.status;
    }
    if (response.createdAt !== undefined) {
      attributes['CreatedAt'] = response.createdAt.toISOString();
    }
    if (response.lastUpdatedAt !== undefined) {
      attributes['LastUpdatedAt'] = response.lastUpdatedAt.toISOString();
    }
    if (response.workloadIdentityDetails !== undefined) {
      attributes['WorkloadIdentityDetails'] = camelToPascalCaseKeys(
        response.workloadIdentityDetails,
        SDK_MAP_KEYS
      );
    }
    return attributes;
  }

  /**
   * `GetAgentRuntime` does not return `WorkloadIdentityDetails`; it is only available from the
   * cached attributes.
   */
  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'AgentRuntimeId') {
      return physicalId;
    }

    const response = await this.client.send(
      new GetAgentRuntimeCommand({ agentRuntimeId: physicalId })
    );

    switch (attributeName) {
      // `Arn` is not a CFn attribute; kept as an alias for existing callers.
      case 'Arn':
      case 'AgentRuntimeArn':
        return response.agentRuntimeArn;
      case 'AgentRuntimeName':
        return response.agentRuntimeName;
      case 'AgentRuntimeVersion':
        return response.agentRuntimeVersion;
      case 'Status':
        return response.status;
      case 'CreatedAt':
        return response.createdAt?.toISOString();
      case 'LastUpdatedAt':
        return response.lastUpdatedAt?.toISOString();
      case 'FailureReason':
        return response.failureReason;
      default:
        throw new Error(
          `Unsupported attribute: ${attributeName} for AWS::BedrockAgentCore::Runtime`
        );
    }
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return RUNTIME_READBACK_KEYS;
  }

  /** GetAgentRuntime never returns these, on a ready runtime either. */
  getDriftUnknownPaths(): string[] {
    return [...UNREAD_PATHS];
  }

  /** UpdateAgentRuntime replaces the whole authorizer, so a revert has to send them again. */
  getDriftSendOnlyPaths(): readonly string[] {
    return UNREAD_PATHS;
  }

  readCurrentState(
    physicalId: string,
    logicalId: string,
    resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, logicalId, resourceType);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::BedrockAgentCore::Runtime') return undefined;
    if (!/^[\w-]+$/.test(physicalId)) return undefined;
    return readAbsenceInRegion(
      this.client,
      context.expectedRegion,
      async () => {
        const { agentRuntimeId } = await this.client.send(
          new GetAgentRuntimeCommand({ agentRuntimeId: physicalId })
        );
        return agentRuntimeId === undefined || agentRuntimeId === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'ResourceNotFoundException')
    );
  }
}
