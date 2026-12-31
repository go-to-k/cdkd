import {
  CreateTagsCommand,
  CreateTransitGatewayMeteringPolicyCommand,
  DeleteTagsCommand,
  DeleteTransitGatewayMeteringPolicyCommand,
  DescribeTransitGatewayMeteringPoliciesCommand,
  EC2Client,
  ModifyTransitGatewayMeteringPolicyCommand,
  type CreateTransitGatewayMeteringPolicyCommandInput,
  type TransitGatewayMeteringPolicy,
} from '@aws-sdk/client-ec2';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { ProvisioningError, ResourceUpdateNotSupportedError } from '../../utils/error-handler.js';
import { logicalIdShown } from '../composite-id.js';
import { cdkdRemedy, deployReplaceCommand, proseQuoted } from '../../utils/pasteable-command.js';
import {
  hasReplayMayCollide,
  isAmbiguousOutcomeError,
  markNonRetryable,
  markRedactedCause,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { rethrowIfThrottled } from '../../deployment/guard-read-retry.js';
import {
  deadlineSleep,
  isResourceDeadlineStop,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';
import { getStackRecords } from '../../deployment/stack-records-scope.js';
import { isUsableAttemptedName } from '../../state/unsettled-properties.js';
import { definedAttributes } from '../attribute-map.js';
import { isoTimestampAttribute } from '../attribute-timestamp.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource } from '../created-resource-sink.js';
import { importRemedyCommand, remedyLogicalId } from '../import-helpers.js';
import { isInterruptedWaitError, startInterruptWatch } from '../interrupt-watch.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { getCurrentStackName } from '../resource-name.js';
import { halfTimeoutWaitCapMs } from '../resource-timeout-registry.js';
import { planTagDiff, refuseMalformedDesiredTags, tagPlanWarning } from '../tag-list.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { readIdList, readOptionalString, type IdListRead } from './ec2-vpc-endpoint/shape.js';
import { readbackEc2Tags } from './ec2/read-network-state.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceProvider,
  ResourceUpdateResult,
  UpdateContext,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { failedReadNote, isTransientReadFailure } from '../status-read-again.js';

const RESOURCE_TYPE = 'AWS::EC2::TransitGatewayMeteringPolicy';
const NOT_FOUND = 'InvalidTransitGatewayMeteringPolicyId.NotFound';
/** EC2 allows one policy per transit gateway. */
const GATEWAY_TAKEN = 'MeteringPolicyLimitExceeded';

const READBACK_KEYS: readonly string[] = ['MiddleboxAttachmentIds', 'Tags', 'TransitGatewayId'];

function policyAttributes(
  policy: TransitGatewayMeteringPolicy | undefined,
  physicalId: string
): Record<string, unknown> {
  return definedAttributes({
    TransitGatewayMeteringPolicyId: physicalId,
    State: policy?.State,
    UpdateEffectiveAt: isoTimestampAttribute(policy?.UpdateEffectiveAt),
  });
}

function usableIds(value: unknown): readonly string[] {
  const read = readIdList(value);
  return 'ids' in read ? read.ids : [];
}

function isGone(policy: TransitGatewayMeteringPolicy | undefined): boolean {
  return policy === undefined || policy.State === 'deleted' || policy.State === 'deleting';
}

/**
 * An SDK provider because Cloud Control's create handler fails with InternalFailure where
 * CloudFormation's succeeds (#8878). Its entries stay on Cloud Control, which creates them.
 */
export class EC2TransitGatewayMeteringPolicyProvider implements ResourceProvider {
  private readonly ec2Client: EC2Client;
  private createClient: Promise<EC2Client> | undefined;
  private logger = getLogger().child('EC2TransitGatewayMeteringPolicyProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::EC2::TransitGatewayMeteringPolicy',
      new Set(['TransitGatewayId', 'MiddleboxAttachmentIds', 'Tags']),
    ],
  ]);

  /**
   * A removed MiddleboxAttachmentIds empties the list. CloudFormation's handler empties it too,
   * then fails on its own null pointer.
   */
  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::EC2::TransitGatewayMeteringPolicy',
      new Set(['TransitGatewayId', 'MiddleboxAttachmentIds', 'Tags']),
    ],
  ]);

  policyWait = {
    pollIntervalMs: 2_000,
    timeoutMs: 300_000,
    sleep: (ms: number): Promise<void> => deadlineSleep(ms),
  };

  constructor() {
    this.ec2Client = getAwsClients().ec2;
  }

  /**
   * EC2 refuses a second create on the gateway, and a repeated add or remove of an id: an SDK
   * retry of a succeeded 5xx would fail on its own first attempt. An engine retry of an update
   * reads the policy again.
   */
  private getSingleSendClient(): Promise<EC2Client> {
    const shared = this.ec2Client;
    if (!(shared instanceof EC2Client)) return Promise.resolve(shared);
    this.createClient ??= shared.config.region().then(
      (region) => withoutServerErrorRetries(new EC2Client({ ...ambientClientDefaults(), region })),
      (error: unknown) => {
        this.createClient = undefined;
        throw error;
      }
    );
    return this.createClient;
  }

  /** AWS's text can name the caller, so the message carries its class and debug its text. */
  private wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const wrapped = build(mask(failure.summary));
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  private meteringPolicyRefusal(
    logicalId: string,
    what: string,
    physicalId?: string
  ): ProvisioningError {
    return markNonRetryable(
      new ProvisioningError(
        safeMsg`${what} for transit gateway metering policy ${logicalId}` +
          ` — the policy was not ${physicalId === undefined ? 'created' : 'updated'}`,
        RESOURCE_TYPE,
        logicalId,
        physicalId
      )
    );
  }

  /** `dropped` names a property a replayed state record holds malformed: warned about, not sent. */
  private createInput(
    logicalId: string,
    properties: Record<string, unknown>,
    context: CreateContext | undefined
  ): { input: CreateTransitGatewayMeteringPolicyCommandInput; dropped?: string } {
    const gateway = readOptionalString(properties['TransitGatewayId']);
    if (gateway.kind !== 'usable') {
      throw this.meteringPolicyRefusal(logicalId, 'TransitGatewayId must be a transit gateway id');
    }
    const input: CreateTransitGatewayMeteringPolicyCommandInput = {
      TransitGatewayId: gateway.value,
    };
    const middleboxes = readIdList(properties['MiddleboxAttachmentIds']);
    const malformed = middleboxes.kind === 'malformed';
    if (malformed && context?.replayingState !== true) {
      throw this.meteringPolicyRefusal(logicalId, 'MiddleboxAttachmentIds must be a list of ids');
    }
    if (middleboxes.kind === 'usable' && middleboxes.ids.length > 0) {
      input.MiddleboxAttachmentIds = middleboxes.ids;
    }
    const tags = refuseMalformedDesiredTags(properties['Tags'], RESOURCE_TYPE, logicalId);
    if (tags.length > 0) {
      input.TagSpecifications = [{ ResourceType: 'transit-gateway-metering-policy', Tags: tags }];
    }
    return malformed ? { input, dropped: 'MiddleboxAttachmentIds' } : { input };
  }

  refuseCreate(
    logicalId: string,
    _resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): void {
    this.createInput(logicalId, properties, context);
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    const { input, dropped } = this.createInput(logicalId, properties, context);
    let effectiveProperties: Record<string, unknown> | undefined;
    if (dropped !== undefined) {
      this.logger.warn(
        safeMsg`Transit gateway metering policy ${logicalId}: the recorded ${dropped} is not a list of ids; the policy is created without it`
      );
      effectiveProperties = { ...properties };
      delete effectiveProperties[dropped];
    }
    this.logger.debug(safeMsg`Creating transit gateway metering policy ${logicalId}`);
    let policyId: string | undefined;
    try {
      const client = await this.getSingleSendClient();
      const response = await client.send(new CreateTransitGatewayMeteringPolicyCommand(input));
      policyId = response.TransitGatewayMeteringPolicy?.TransitGatewayMeteringPolicyId;
      if (!policyId) {
        throw new ProvisioningError(
          safeMsg`CreateTransitGatewayMeteringPolicy returned no id for ${logicalId}`,
          resourceType,
          logicalId
        );
      }
      reportCreatedResource(logicalId, resourceType, policyId);
      const policy = await this.waitForAvailable(policyId, logicalId, mask);
      return {
        physicalId: policyId,
        attributes: policyAttributes(policy, policyId),
        ...(effectiveProperties !== undefined && { effectiveProperties }),
      };
    } catch (error) {
      let thrown: unknown = error;
      if (!isInterruptedWaitError(error) && !(error instanceof ProvisioningError)) {
        const cause = error instanceof Error ? error : undefined;
        const holder =
          policyId === undefined && errorNamed(error, GATEWAY_TAKEN)
            ? await this.holderNote(input.TransitGatewayId, logicalId, mask)
            : '';
        thrown = this.wrapCaughtError(
          mask,
          error,
          (text) =>
            new ProvisioningError(
              `Failed to create transit gateway metering policy ${logicalId}: ${text}${holder}`,
              resourceType,
              logicalId,
              policyId,
              cause
            )
        );
      }
      if (policyId !== undefined) {
        // A second create would only be refused for this policy, hiding what failed.
        if (thrown instanceof Error) markNonRetryable(thrown);
        markCreatedBeforeFailure(thrown, logicalId, resourceType, policyId);
      }
      throw thrown;
    }
  }

  /**
   * Must not say "already exists": that reads as a name collision, whose replacement path deletes
   * the old policy first and is then refused all the same.
   */
  private async holderNote(
    gatewayId: string | undefined,
    logicalId: string,
    mask: MaskerFn
  ): Promise<string> {
    const lead = ' The transit gateway has a metering policy, and EC2 allows only one.';
    try {
      const response = await this.ec2Client.send(
        new DescribeTransitGatewayMeteringPoliciesCommand({
          Filters: [{ Name: 'transit-gateway-id', Values: [gatewayId ?? ''] }],
        })
      );
      const holder = response.TransitGatewayMeteringPolicies?.find((p) => !isGone(p));
      const id = holder?.TransitGatewayMeteringPolicyId;
      if (id === undefined) return lead;
      const stackName = getCurrentStackName();
      const nested = stackName?.includes('~') === true;
      const view = getStackRecords();
      // The policy a replacement is leaving is not in live().
      const own = [...(view?.replacing ? [view.replacing] : []), ...(view?.live() ?? [])]
        .filter(([, record]) => record.resourceType === RESOURCE_TYPE && record.physicalId === id)
        .map(([ownId]) => ownId);
      const other = own.find((ownId) => ownId !== logicalId);
      if (other !== undefined) {
        // Imported under a second logical id, it would be deleted with the first.
        const shown = logicalIdShown(other);
        return (
          lead +
          ` It is ${shown} of this same stack: a construct moved or renamed gets a new logical id, ` +
          `which is created before the old one is deleted. ` +
          (nested
            ? 'Deploy'
            : `Move the record with ${proseQuoted(cdkdRemedy('cdkd refactor'))}, or deploy`) +
          ` the removal of ${shown} first. Do not delete or import the policy.`
        );
      }
      if (own.length > 0) {
        return (
          lead +
          ' It is the policy this stack records under the same logical id, so its replacement on' +
          ' that gateway cannot be created first. Deploy its removal, then add it again.'
        );
      }
      if (nested) return lead + safeMsg` It is ${id}: delete it if nothing uses it.`;
      const command = importRemedyCommand(stackName, `${remedyLogicalId(logicalId)}=${id}`);
      return (
        lead + safeMsg` It is ${id}: delete it if nothing uses it, or adopt it with \`${command}\`.`
      );
    } catch (error) {
      this.logger.debug(
        mask(
          safeMsg`Could not look up the metering policy of ${gatewayId ?? 'the transit gateway'}: ${describeAwsFailure(error).detail}`
        )
      );
      return lead;
    }
  }

  private async describe(policyId: string): Promise<TransitGatewayMeteringPolicy | undefined> {
    try {
      const response = await this.ec2Client.send(
        new DescribeTransitGatewayMeteringPoliciesCommand({
          TransitGatewayMeteringPolicyIds: [policyId],
        })
      );
      return response.TransitGatewayMeteringPolicies?.find(
        (p) => p.TransitGatewayMeteringPolicyId === policyId
      );
    } catch (error) {
      if (errorNamed(error, NOT_FOUND)) return undefined;
      throw error;
    }
  }

  /**
   * CloudFormation records `State` as `available`. EC2 usually reports it on the first read, so
   * `--no-wait` does not skip this.
   */
  private async waitForAvailable(
    policyId: string,
    logicalId: string,
    mask: MaskerFn
  ): Promise<TransitGatewayMeteringPolicy> {
    const { pollIntervalMs, timeoutMs, sleep } = this.policyWait;
    const deadline = Date.now() + halfTimeoutWaitCapMs(RESOURCE_TYPE, timeoutMs);
    const watch = startInterruptWatch(`Transit gateway metering policy ${logicalId} wait`);
    let last: TransitGatewayMeteringPolicy | undefined;
    let unanswered: unknown;
    try {
      for (;;) {
        if (watch.isInterrupted()) throw watch.onInterrupted();
        try {
          last = await this.describe(policyId);
          unanswered = undefined;
        } catch (error) {
          if (!isTransientReadFailure(error)) throw error;
          unanswered = error;
          this.logger.debug(
            mask(
              `Transit gateway metering policy ${policyId}: not readable yet (${describeAwsFailure(error).summary})`
            )
          );
        }
        if (last?.State === 'available') return last;
        const leaving = last !== undefined && isGone(last);
        if (leaving || Date.now() >= deadline) {
          throw markNonRetryable(
            new ProvisioningError(
              safeMsg`Transit gateway metering policy ${logicalId} (${policyId}) is ${last?.State ?? 'unreadable'}` +
                (leaving
                  ? ', so it will not become available'
                  : ', and the wait for it to become available ran out' +
                    failedReadNote(unanswered)),
              RESOURCE_TYPE,
              logicalId,
              policyId
            )
          );
        }
        await sleep(pollIntervalMs);
      }
    } finally {
      watch.dispose();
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
      context?.expectedRegion ? await this.ec2Client.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    const mask = maskerOrIdentity(context?.maskSecrets);
    refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
    if (properties['TransitGatewayId'] !== previousProperties['TransitGatewayId']) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `TransitGatewayId cannot change in place; re-deploy with ${deployReplaceCommand()}`
      );
    }
    const desired = readIdList(properties['MiddleboxAttachmentIds']);
    if (desired.kind === 'malformed') {
      throw this.meteringPolicyRefusal(
        logicalId,
        'MiddleboxAttachmentIds must be a list of ids',
        physicalId
      );
    }
    try {
      const policy = await this.applyMiddleboxes(
        logicalId,
        physicalId,
        usableIds(properties['MiddleboxAttachmentIds']),
        readIdList(previousProperties['MiddleboxAttachmentIds']),
        mask,
        context
      );

      const plan = planTagDiff(previousProperties['Tags'], properties['Tags']);
      // After a failed tag write the record may name tags AWS lacks: send every declared one.
      const set =
        context?.unsettledProperties?.has('Tags') === true
          ? planTagDiff([], properties['Tags']).set
          : plan.set;
      const warning = tagPlanWarning(plan, resourceType, physicalId);
      if (warning !== undefined) this.logger.warn(warning);
      if (plan.remove.length > 0 || set.size > 0) context?.markUnsettled?.('Tags');
      if (plan.remove.length > 0) {
        await this.ec2Client.send(
          new DeleteTagsCommand({
            Resources: [physicalId],
            Tags: plan.remove.map((Key) => ({ Key })),
          })
        );
      }
      if (set.size > 0) {
        await this.ec2Client.send(
          new CreateTagsCommand({
            Resources: [physicalId],
            Tags: [...set].map(([Key, Value]) => ({ Key, Value })),
          })
        );
      }
      return {
        physicalId,
        wasReplaced: false,
        ...(policy !== undefined && { attributes: policyAttributes(policy, physicalId) }),
      };
    } catch (error) {
      if (isInterruptedWaitError(error) || error instanceof ProvisioningError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update transit gateway metering policy ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  /**
   * Returns the settled policy, or `undefined` when the list needed no read. EC2 refuses to add an id
   * the policy has and to remove one it lacks, so the change is made against the live list.
   */
  private async applyMiddleboxes(
    logicalId: string,
    physicalId: string,
    want: readonly string[],
    recorded: IdListRead,
    mask: MaskerFn,
    context: UpdateContext | undefined
  ): Promise<TransitGatewayMeteringPolicy | undefined> {
    const have = recorded.kind === 'usable' ? recorded.ids : [];
    if (
      context?.unsettledProperties?.has('MiddleboxAttachmentIds') !== true &&
      recorded.kind !== 'malformed' &&
      want.length === have.length &&
      want.every((id) => have.includes(id))
    ) {
      return undefined;
    }
    const read = await this.describe(physicalId);
    // An earlier attempt may have landed: its list is not final until the policy is available.
    const policy =
      read === undefined || read.State === 'available'
        ? read
        : await this.waitForAvailable(physicalId, logicalId, mask);
    // A policy that is gone takes the recorded change, so that EC2's not-found fails the update.
    const live = policy === undefined ? have : (policy.MiddleboxAttachmentIds ?? []);
    const add = want.filter((id) => !live.includes(id));
    const remove = have.filter((id) => !want.includes(id) && live.includes(id));
    if (recorded.kind === 'malformed') {
      const left = live.filter((id) => !want.includes(id));
      if (left.length > 0) {
        this.logger.warn(
          safeMsg`Transit gateway metering policy ${logicalId}: the recorded MiddleboxAttachmentIds is not a list of ids, so cdkd left ${left.join(', ')} in place. Remove what the template does not name yourself.`
        );
      }
    }
    if (add.length === 0 && remove.length === 0) return policy;
    context?.markUnsettled?.('MiddleboxAttachmentIds');
    const client = await this.getSingleSendClient();
    let landed: TransitGatewayMeteringPolicy | undefined;
    try {
      await client.send(
        new ModifyTransitGatewayMeteringPolicyCommand({
          TransitGatewayMeteringPolicyId: physicalId,
          ...(add.length > 0 && { AddMiddleboxAttachmentIds: add }),
          ...(remove.length > 0 && { RemoveMiddleboxAttachmentIds: remove }),
        })
      );
    } catch (error) {
      // The answer was lost, or EC2 refused the SDK's repeat of a change it had made.
      if (!isAmbiguousOutcomeError(error) && !hasReplayMayCollide(error)) throw error;
      landed = await this.waitForAvailable(physicalId, logicalId, mask).catch((e: unknown) => {
        if (isInterruptedWaitError(e)) throw e;
        if (isResourceDeadlineStop(e)) throwIfDeadlineExpired(error);
        return undefined;
      });
      const held = landed?.MiddleboxAttachmentIds ?? [];
      if (
        landed === undefined ||
        !add.every((id) => held.includes(id)) ||
        remove.some((id) => held.includes(id))
      ) {
        throw error;
      }
    }
    // Behind a lost answer the ids may be another writer's, and a marked id can be removed.
    if (landed !== undefined) return landed;
    if (add.length > 0) context?.markAttempted?.('MiddleboxAttachmentIds', add);
    return this.waitForAvailable(physicalId, logicalId, mask);
  }

  /**
   * No wait: right after the call EC2 reads the policy as not found and lets the gateway take a
   * new one. Entries still on the policy go with it.
   */
  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    try {
      await this.ec2Client.send(
        new DeleteTransitGatewayMeteringPolicyCommand({
          TransitGatewayMeteringPolicyId: physicalId,
        })
      );
    } catch (error) {
      if (errorNamed(error, NOT_FOUND)) {
        assertRegionMatch(
          await this.ec2Client.config.region(),
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
        this.logger.debug(
          mask(`Transit gateway metering policy ${physicalId} does not exist, skipping deletion`)
        );
        return;
      }
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete transit gateway metering policy ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'TransitGatewayMeteringPolicyId') return physicalId;
    const policy = await this.describe(physicalId);
    return policy === undefined ? undefined : policyAttributes(policy, physicalId)[attributeName];
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return READBACK_KEYS;
  }

  getDriftUnorderedPaths(_resourceType: string): string[] {
    return ['MiddleboxAttachmentIds'];
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const policy = await this.describe(physicalId);
    if (policy === undefined || isGone(policy)) return RESOURCE_NOT_FOUND;
    const result: Record<string, unknown> = {};
    if (policy.TransitGatewayId !== undefined) result['TransitGatewayId'] = policy.TransitGatewayId;
    const middleboxes = policy.MiddleboxAttachmentIds ?? [];
    if (middleboxes.length > 0 || properties?.['MiddleboxAttachmentIds'] != null) {
      result['MiddleboxAttachmentIds'] = [...middleboxes];
    }
    const tags = readbackEc2Tags(policy.Tags, properties, undefined);
    if (tags !== undefined) result['Tags'] = tags;
    return result;
  }

  /** Leaves out the attachments no template of this stack named, so convergence keeps them. */
  async readUnsettled(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>,
    desiredProperties?: Record<string, unknown>,
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const key = 'MiddleboxAttachmentIds';
    const live = await this.readCurrentState(physicalId, logicalId, resourceType, {
      ...recordedProperties,
      [key]: [],
    });
    if (live === undefined || live === RESOURCE_NOT_FOUND || !names.has(key)) return live;
    const named = new Set([
      ...[...(attemptedItems?.get(key) ?? [])].filter(isUsableAttemptedName),
      ...usableIds(recordedProperties?.[key]),
      ...usableIds(desiredProperties?.[key]),
    ]);
    const held = usableIds((live as Record<string, unknown>)[key]);
    return { ...live, [key]: held.filter((id) => named.has(id)) };
  }

  /** A failed read keeps the list unsettled. Tags do not move with `State`. */
  async unsettledInTransition(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    names: ReadonlySet<string>
  ): Promise<ReadonlySet<string>> {
    const key = 'MiddleboxAttachmentIds';
    if (!names.has(key)) return new Set();
    try {
      const policy = await this.describe(physicalId);
      return policy === undefined || policy.State === 'available' ? new Set() : new Set([key]);
    } catch (error) {
      rethrowIfThrottled(error);
      return new Set([key]);
    }
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== RESOURCE_TYPE || !/^tgw-mp-[0-9a-f]+$/.test(physicalId)) return undefined;
    return readAbsenceInRegion(
      this.ec2Client,
      context.expectedRegion,
      async () => {
        const { TransitGatewayMeteringPolicies: listed } = await this.ec2Client.send(
          new DescribeTransitGatewayMeteringPoliciesCommand({
            TransitGatewayMeteringPolicyIds: [physicalId],
          })
        );
        if (listed === undefined) return undefined;
        if (listed.length === 0) return true;
        const policy = listed.length === 1 ? listed[0] : undefined;
        if (policy?.TransitGatewayMeteringPolicyId !== physicalId) return undefined;
        return policy.State === 'deleted';
      },
      (error) => errorNamed(error, NOT_FOUND)
    );
  }

  /** A policy has no name, so only `--resource <logicalId>=<tgw-mp-id>` names one. */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (!input.knownPhysicalId) return null;
    const policy = await this.describe(input.knownPhysicalId);
    if (isGone(policy)) return null;
    return {
      physicalId: input.knownPhysicalId,
      attributes: policyAttributes(policy, input.knownPhysicalId),
    };
  }
}
