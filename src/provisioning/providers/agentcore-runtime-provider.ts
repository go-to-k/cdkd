/**
 * SDK Provider for AWS::BedrockAgentCore::Runtime
 *
 * Uses direct SDK calls instead of Cloud Control API because:
 * 1. CC API CREATE is async - it returns IN_PROGRESS, then polls for completion
 * 2. IAM role propagation to BedrockAgentCore is very slow (30-60+ seconds)
 * 3. When CC API polling returns FAILED (role validation), cdkd retries CREATE
 * 4. But the first CREATE actually succeeded asynchronously in the background
 * 5. The retry then fails with "already exists"
 * 6. CC API ClientToken caches the failure result, making it worse
 *
 * With direct SDK calls, we can:
 * - Call CreateAgentRuntime synchronously
 * - Get immediate error responses for IAM propagation issues
 * - Retry with proper exponential backoff
 * - Avoid the async CREATE + polling + retry conflict
 */
import {
  BedrockAgentCoreControlClient,
  CreateAgentRuntimeCommand,
  UpdateAgentRuntimeCommand,
  DeleteAgentRuntimeCommand,
  GetAgentRuntimeCommand,
  ListTagsForResourceCommand,
  TagResourceCommand,
  UntagResourceCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { markNotGone } from '../not-gone.js';
import {
  isThrottlingError,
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
import { planTagDiff, tagMapAsList, tagPlanWarning, type CfnTagEntry } from '../tag-list.js';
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
import { readCurrentState, importImpl } from './agentcore-runtime/read-state.js';
import {
  keptIdempotentRuntimeNote,
  retireFailedRuntimeCreate,
  waitForRuntimeReady,
  waitForRuntimeGoneAfterDelete,
  waitForRuntimeSettledBeforeDelete,
  type RuntimeWaitDeps,
} from './agentcore-runtime/wait.js';
import { abortableSleep, deferReadiness } from '../deferred-readiness.js';

/**
 * Backoff between attempts of a post-create tag call (go-to-k/cdkd#2762); its
 * length is the number of retries. Kept short: it runs inside one create.
 */
export const CREATE_TAG_RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000, 4000];

/**
 * A post-create tag call's failure worth retrying in place: a throttle, or a
 * not-found from a runtime the create call just returned (read-after-create
 * lag). Retrying here matters because the alternative is worse: the failure
 * would reach the engine's retry, which replays the whole create, and a second
 * `CreateAgentRuntime` collides with the runtime this attempt made.
 */
function isTransientTagFailure(error: unknown): boolean {
  return (
    isThrottlingError(error) ||
    error instanceof ResourceNotFoundException ||
    (error instanceof Error && error.name === 'ResourceNotFoundException')
  );
}

/** A non-empty plain object: the only shape these config blocks can send. */
function isNonEmptyObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0
  );
}

/**
 * Write the members `CreateAgentRuntime` and `UpdateAgentRuntime` take in the
 * same shape: `RequestHeaderConfiguration` (a union, `{}` names no member),
 * `FilesystemConfigurations`, `CapacityProviderConfiguration`,
 * `PlatformVersion`, `HooksConfiguration`, `ResourceConfigurations`,
 * `CpuConfigurations` and `WorkloadIdentityTemplateArn`. An EMPTY value — the `{}` / `[]` / `''` placeholder
 * `readCurrentState` emits for an unset field, which `drift --revert` hands
 * back — is left out, as an absent one is: `UpdateAgentRuntime` is a full
 * replace, so omitting a field is how it is cleared, and AWS refuses an empty
 * union or platform version rather than reading it as "unset". A TEMPLATE's
 * `RequestHeaderConfiguration: {}` never gets here (#7921, `empty-structs.ts`).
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
  // `HooksConfiguration` / `ResourceConfigurations` (PR #6630). MEASURED
  // us-east-1 2026-11-20: an update omitting them clears both, and
  // CloudFormation clears both when a template drops them, so omission is the
  // removal here too; an empty `{}` / `[]` leaves both absent as well. AWS
  // fills a warmup hook's `Port` (8080) on read, and refuses a create
  // carrying `ResourceConfigurations` without `PlatformVersion: V2`
  // ("resourceConfigurations can only be used when platformVersion is V2"),
  // a refusal surfaced as AWS words it.
  const hooks = properties['HooksConfiguration'];
  if (isNonEmptyObject(hooks)) {
    input['hooksConfiguration'] = pascalToCamelCaseKeys(hooks, CFN_MAP_KEYS);
  }
  const resources = properties['ResourceConfigurations'];
  if (Array.isArray(resources) && resources.length > 0) {
    input['resourceConfigurations'] = pascalToCamelCaseKeys(resources, CFN_MAP_KEYS);
  }
  // `CpuConfigurations` is create-only in the CloudFormation schema, so a
  // changed value replaces the runtime; an unchanged one is still sent on
  // update. MEASURED us-east-1 (go-to-k/cdkd#7855): an
  // `UpdateAgentRuntime` omitting it on an X86_64 runtime is refused
  // ("cpuConfigurations.architecture cannot be changed after
  // CreateAgentRuntime (existing=X86_64, requested=ARM64)"), so every update
  // of such a runtime needs it. AWS also refuses it beside
  // `capacityProviderConfiguration`, a ValidationException cdkd relays.
  // `WorkloadIdentityTemplateArn` is the one member omission does NOT clear
  // (MEASURED us-east-1, #7855): `UpdateAgentRuntime` refuses adding it
  // ("can only be set by CreateAgentRuntime"), accepts a different template,
  // and accepts an update omitting it while KEEPING the live value.
  // CloudFormation replaces the runtime when a template drops it, so a
  // presence toggle is a replacement in replacement-rules
  // (`workloadIdentityTemplatePresenceToggled`) and never reaches here.
  const cpus = properties['CpuConfigurations'];
  if (Array.isArray(cpus) && cpus.length > 0) {
    input['cpuConfigurations'] = pascalToCamelCaseKeys(cpus, CFN_MAP_KEYS);
  }
  const workloadTemplate = properties['WorkloadIdentityTemplateArn'];
  if (typeof workloadTemplate === 'string' && workloadTemplate !== '') {
    input['workloadIdentityTemplateArn'] = workloadTemplate;
  }
}

/**
 * AWS BedrockAgentCore Runtime Provider
 *
 * Implements resource provisioning for AWS::BedrockAgentCore::Runtime using the
 * BedrockAgentCoreControl SDK.
 */
export class AgentCoreRuntimeProvider implements ResourceProvider {
  client: BedrockAgentCoreControlClient;
  logger: ConsoleLogger = getLogger().child('AgentCoreRuntimeProvider');
  /** The wait between post-create tag attempts; replaced in unit tests. */
  protected sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

  /** What the status waits read through (go-to-k/cdkd#6490). */
  private waitDeps(): RuntimeWaitDeps {
    return {
      client: this.client,
      sleep: (ms) => this.sleep(ms),
      debug: (message) => this.logger.debug(message),
    };
  }

  /**
   * The status and `lastUpdatedAt` a create or update records: the READY
   * read's once the wait saw it. Under `--no-wait` (`CDKD_NO_WAIT=true`),
   * which returns while the runtime is still CREATING / UPDATING
   * (go-to-k/cdkd#6490), the call's own status and no `lastUpdatedAt`:
   * that one moves again when the runtime settles, and `CreateAgentRuntime`
   * answers none (measured, go-to-k/cdkd#7009). Cloud Control's handler
   * waits for READY too.
   */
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
      // go-to-k/cdkd#6940: the same wait, run later if the deploy needs it.
      deferReadiness(logicalId, resourceType, agentRuntimeId, (signal) =>
        waitForRuntimeReady(
          // The deploy's abort stops the poll at its next sleep.
          { ...this.waitDeps(), sleep: (ms) => abortableSleep((d) => this.sleep(d), ms, signal) },
          agentRuntimeId,
          logicalId,
          resourceType,
          operation,
          mask
        )
      );
      // No `lastUpdatedAt`: the call's answer moves again by READY, and the
      // deferred wait's re-read fills a key the record lacks.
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

  /**
   * Send a post-create tag call, retrying only {@link isTransientTagFailure}
   * on {@link CREATE_TAG_RETRY_DELAYS_MS}; anything else, or the last
   * attempt's failure, is thrown as it is.
   */
  private async sendCreateTagCall<T>(send: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await send();
      } catch (error) {
        const delay = CREATE_TAG_RETRY_DELAYS_MS[attempt];
        if (delay === undefined || !isTransientTagFailure(error)) throw error;
        this.logger.debug(
          safeMsg`Post-create tag call failed transiently (${describeAwsFailure(error).summary}); retrying in ${delay}ms`
        );
        await this.sleep(delay);
      }
    }
  }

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
    // A post-create step's failure (`markAuxiliaryFailure`) is not this
    // resource's name collision, whatever AWS's text says.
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
        // Sent on create; diffed by TagResource / UntagResource on update,
        // removal included (`UpdateAgentRuntime` takes no tags).
        'Tags',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.client = awsClients.bedrockAgentCoreControl;
  }

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  /**
   * Create a BedrockAgentCore Runtime
   */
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
    // The runtime id once CreateAgentRuntime has RETURNED: from then on a
    // failure leaves a runtime no state record holds.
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
        // CFn template has ProtocolConfiguration as a string (e.g. "HTTP"),
        // but the SDK expects an object { serverProtocol: "HTTP" }
        const proto = properties['ProtocolConfiguration'];
        if (typeof proto === 'string') {
          input['protocolConfiguration'] = { serverProtocol: proto };
        } else {
          input['protocolConfiguration'] = pascalToCamelCaseKeys(proto, CFN_MAP_KEYS);
        }
      }
      // Skip empty LifecycleConfiguration (CFn template may have {} which SDK rejects)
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
      // go-to-k/cdkd#5511: report before the post-create tag check.
      reportCreatedResource(logicalId, resourceType, agentRuntimeId);

      this.logger.debug(`Created BedrockAgentCore Runtime: ${agentRuntimeId} (${agentRuntimeArn})`);

      // READY first (go-to-k/cdkd#6490): a tag check that fails then leaves a
      // settled runtime, which the catch's retire can delete.
      const settled = await this.settledStatus(
        agentRuntimeId,
        logicalId,
        resourceType,
        'create',
        response,
        maskerOrIdentity(context?.maskSecrets)
      );

      if (desiredTags.length > 0) {
        await this.ensureCreateTags(agentRuntimeId, agentRuntimeArn, desiredTags);
      }

      return {
        physicalId: agentRuntimeId,
        attributes: this.buildAttributes({ ...response, ...settled }, agentRuntimeName),
      };
    } catch (error) {
      if (createdRuntimeId !== undefined) markAuxiliaryFailure(error, logicalId);
      const mask = maskerOrIdentity(context?.maskSecrets);
      // go-to-k/cdkd#2169: a runtime this call created is deleted again, as
      // CloudFormation's CREATE_FAILED rollback does, so the next deploy's
      // create does not meet it under the same name. Not on Ctrl-C: the
      // interrupt stops cdkd starting new calls, and the journal mark below
      // leaves the runtime to `cdkd rollback`. Not under a declared
      // ClientToken: AWS's idempotency may have answered with an existing
      // runtime another deploy's state holds, so it is reported, not deleted.
      let survivor: string | undefined;
      if (createdRuntimeId !== undefined && !isInterruptedWaitError(error)) {
        const region = await this.client.config.region().catch(() => undefined);
        survivor =
          properties['ClientToken'] !== undefined
            ? keptIdempotentRuntimeNote(createdRuntimeId, region, mask)
            : await retireFailedRuntimeCreate(this.waitDeps(), createdRuntimeId, region, mask);
      }
      const cause = error instanceof Error ? error : undefined;
      // A cdkd-authored failure (the READY wait's, go-to-k/cdkd#6490) already
      // names the runtime: it is kept as it is, as update() does, rather than
      // wrapped into a doubled message. A survivor note is APPENDED to the
      // original failure, never swapped in.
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
          // Retired: nothing is left for the failed-CREATE journal to name.
          // Still terminal: the delete returned while the runtime may be
          // DELETING, and a replayed create under the same name would meet it.
          retractCreatedResource(logicalId, resourceType, createdRuntimeId);
          markNonRetryable(thrown);
        } else {
          // The runtime survives (the delete failed or was not attempted: a
          // declared ClientToken, an interrupt) with no state record: name it for the failed-CREATE journal
          // (`cdkd rollback --revert-failed`). A replayed create could only
          // meet it, so a survivor the delete could not remove is terminal.
          if (survivor !== undefined) markNonRetryable(thrown);
          markCreatedBeforeFailure(thrown, logicalId, resourceType, createdRuntimeId);
        }
      }
      throw thrown;
    }
  }

  /**
   * Update a BedrockAgentCore Runtime
   */
  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    this.logger.debug(`Updating BedrockAgentCore Runtime ${logicalId}: ${physicalId}`);
    // go-to-k/cdkd#2613: the physical id is the bare runtime id, so a client in another region than
    // the state record would send `UpdateAgentRuntime` to a region this record was not written
    // through. Ahead of the RoleArn check so the refusal names the region, not a symptom, and outside
    // the try so it is not re-labelled as an AWS failure. Refuse before any call; the client's
    // region is resolved only when there is one to compare with.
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

    // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
    desiredRuntimeTags(properties['Tags'], resourceType, logicalId, physicalId);
    // go-to-k/cdkd#7921: an empty struct CloudFormation refuses, before any call.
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
      // A full replace: a field left out here is CLEARED on AWS, which is how a
      // property removed from the template is reset, as CloudFormation does
      // (issue #1160). A CloudFormation A/B (us-east-1) cleared a removed
      // Description / AuthorizerConfiguration / ProtocolConfiguration /
      // EnvironmentVariables and put a removed LifecycleConfiguration back to
      // the service defaults (900 / 28800), exactly what this call leaves when
      // it omits them; so no `removalDefaults` apply. Never fill an absent
      // field from `previousProperties`. RequestHeaderConfiguration /
      // FilesystemConfigurations / CapacityProviderConfiguration /
      // PlatformVersion / HooksConfiguration / ResourceConfigurations /
      // CpuConfigurations / WorkloadIdentityTemplateArn ride the same call (`writeSharedRuntimeMembers`), so
      // a removed one is cleared by its omission too, with three exceptions
      // (#7855): AWS refuses adding or removing CapacityProviderConfiguration
      // after creation, as CloudFormation's update fails; AWS keeps a removed
      // PlatformVersion (V1 stays V1), as CloudFormation does; and a removed
      // WorkloadIdentityTemplateArn is a replacement (replacement-rules).
      // `Tags` is not an `UpdateAgentRuntime` member: it is diffed below.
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
      // `''` is the readback's placeholder for no description, which a drift
      // revert sends back. AWS refuses it ("Member must have length greater
      // than or equal to 1", measured us-east-1, go-to-k/cdkd#6651); leaving it
      // out clears the description on this full replace, which is what `''`
      // means.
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
      // syncTags' own refusal (no runtime ARN) is cdkd's: pass it through.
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

  /**
   * Make sure a new runtime carries the tags `CreateAgentRuntime` was sent.
   *
   * Observed on real AWS (go-to-k/cdkd#2762 integ, us-east-1): a
   * `CreateAgentRuntime` whose CloudTrail `requestParameters.tags` held the
   * template's tags succeeded, after three `ValidationException` attempts, and
   * `ListTagsForResource` answered `{}` both right after the create and once
   * the runtime was READY; no `TagResource` / `UntagResource` /
   * `UpdateAgentRuntime` ran in between. Why AWS dropped them is not known
   * (a guess, unverified: the earlier failed attempts). So the tags are read
   * back and any key missing or holding another value is set with
   * `TagResource`, which is idempotent; a runtime that kept them gets no
   * further call. A read that fails sets every desired tag instead.
   */
  private async ensureCreateTags(
    agentRuntimeId: string,
    resourceArn: string,
    desired: CfnTagEntry[]
  ): Promise<void> {
    let live: Record<string, string> | undefined;
    try {
      live =
        (
          await this.sendCreateTagCall(() =>
            this.client.send(new ListTagsForResourceCommand({ resourceArn }))
          )
        ).tags ?? {};
    } catch (err) {
      this.logger.debug(
        safeMsg`Could not read the tags of new runtime ${agentRuntimeId} (${describeAwsFailure(err).detail}); setting every declared tag`
      );
    }
    const missing = Object.fromEntries(
      desired.filter((t) => live?.[t.Key] !== t.Value).map((t) => [t.Key, t.Value])
    );
    if (Object.keys(missing).length === 0) return;
    if (live !== undefined) {
      this.logger.debug(
        safeMsg`New runtime ${agentRuntimeId} lacks ${Object.keys(missing).length} of the tag(s) CreateAgentRuntime was sent; setting them with TagResource`
      );
    }
    await this.sendCreateTagCall(() =>
      this.client.send(new TagResourceCommand({ resourceArn, tags: missing }))
    );
  }

  /**
   * Apply a top-level `Tags` change through `TagResource` / `UntagResource`
   * on the runtime ARN. Both sides are read through `planTagDiff`
   * (go-to-k/cdkd#3994): only removed keys are untagged, only new or changed
   * ones are set, and a recorded Tags cdkd cannot read untags nothing.
   * Reserved `aws:` keys are never sent. The ARN comes from the
   * `UpdateAgentRuntime` response, else from `GetAgentRuntime`.
   */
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

  /**
   * Delete a BedrockAgentCore Runtime
   */
  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    this.logger.debug(`Deleting BedrockAgentCore Runtime ${logicalId}: ${physicalId}`);

    // go-to-k/cdkd#6490: a runtime still CREATING / UPDATING (a `--no-wait`
    // or interrupted deploy) settles first. Best effort, in every mode.
    await waitForRuntimeSettledBeforeDelete(this.waitDeps(), physicalId, logicalId);

    try {
      await this.client.send(
        new DeleteAgentRuntimeCommand({
          agentRuntimeId: physicalId,
        })
      );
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
      // The wrap names an AWS failure by its CLASS, and the delete classifiers
      // read `NotFoundException` in a message as "already deleted": only the
      // typed not-found above means this resource is gone (go-to-k/cdkd#2319).
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
    }

    // go-to-k/cdkd#7132: the runtime holds its name while DELETING (~3 min).
    await waitForRuntimeGoneAfterDelete(
      { ...this.waitDeps(), logger: this.logger },
      physicalId,
      logicalId,
      resourceType
    );
    this.logger.debug(`Successfully deleted BedrockAgentCore Runtime ${logicalId}`);
  }

  /**
   * Build the CFn read-only attribute map recorded in cdkd state for
   * `Fn::GetAtt` resolution.
   *
   * CloudFormation exposes `AWS::BedrockAgentCore::Runtime`'s read-only
   * attributes under the names `AgentRuntimeArn` / `AgentRuntimeId` /
   * `AgentRuntimeVersion` / `Status` / `CreatedAt` / `LastUpdatedAt` /
   * `WorkloadIdentityDetails` (the type's registry-schema
   * `readOnlyProperties`). The stored `attributes` map is looked up BY CFn
   * attribute name during output / cross-resource `Fn::GetAtt` resolution
   * (`constructAttribute` in `deployment/intrinsic-resolver/getatt.ts` never calls
   * `getAttribute`), so the keys MUST match those CFn names. The previous
   * `Arn` key meant `Fn::GetAtt [Runtime, AgentRuntimeArn]` missed the
   * cached attribute, fell through to the unknown-attribute guard, and hard
   * -failed because the physical id (the runtime name) is not ARN-shaped
   * (issue #1179).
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
    // `definedAttributes` (issue #3077): a member the response did not carry
    // is ABSENT, never a present-but-`undefined` key and never `''` -- the
    // import path used to pass `agentRuntimeName ?? ''` here.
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
    // go-to-k/cdkd#7009: moved by every in-place update; recorded from the
    // READY read (create's own answer carries none).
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
   * Get resource attribute (for a live `Fn::GetAtt` fetch, e.g. `cdkd
   * orphan`). Output / cross-resource resolution reads the cached
   * `attributes` map written by {@link buildAttributes}; this live path
   * covers callers that bypass that cache.
   *
   * `WorkloadIdentityDetails` is NOT resolvable here because
   * `GetAgentRuntime` does not return it (it is a create/update-time
   * response field only); it stays available via the cached attributes.
   */
  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    // The physical id IS the runtime id - a known-correct answer with no
    // API call needed.
    if (attributeName === 'AgentRuntimeId') {
      return physicalId;
    }

    const response = await this.client.send(
      new GetAgentRuntimeCommand({ agentRuntimeId: physicalId })
    );

    switch (attributeName) {
      // `Arn` is not a CFn attribute of this type; kept as an alias for
      // any caller still using the pre-#1179 key.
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
}
