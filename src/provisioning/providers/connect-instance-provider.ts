import {
  ConnectClient,
  CreateInstanceCommand,
  DeleteInstanceCommand,
  DescribeInstanceAttributeCommand,
  DescribeInstanceCommand,
  ListInstanceAttributesCommand,
  ListInstancesCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateInstanceAttributeCommand,
  InvalidRequestException,
  ResourceNotFoundException,
  type CreateInstanceCommandInput,
  type DirectoryType,
  type Instance,
  type InstanceAttributeType,
} from '@aws-sdk/client-connect';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure, verbosePointerTail } from '../../utils/aws-failure-text.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { CdkdError, ProvisioningError } from '../../utils/error-handler.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../created-resource-sink.js';
import {
  isThrottlingError,
  isTransientServerError,
  markNonRetryable,
  markRedactedCause,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { isInterruptedWaitError, startInterruptWatch } from '../interrupt-watch.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { normalizeAwsTagsToCfn, readNameProperty } from '../import-helpers.js';
import { halfTimeoutWaitCapMs } from '../resource-timeout-registry.js';
import { planTagDiff, refuseMalformedDesiredTags, tagPlanWarning } from '../tag-list.js';
import { acquireIdempotencyToken } from './idempotency-token.js';
import { connectInstanceIdOf } from '../connect-instance-id.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion } from './orphan-absence-ids.js';
import {
  CONNECT_INSTANCE_ASYNC_DEFAULTS,
  CONNECT_INSTANCE_ATTRIBUTE_TYPES,
  CREATE_CALL_ATTRIBUTES,
  INSTANCE_READBACK_KEYS,
  attributesFromList,
  readAttributes,
  removedAttributeResets,
  projectUnsettledAttributes,
} from './connect-instance-attributes.js';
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
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { definedAttributes } from '../attribute-map.js';
import { abortableSleep, deferReadiness } from '../deferred-readiness.js';
import {
  continueAfterDeadline,
  deadlineRetrySleep,
  deadlineSleep,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';
import { failedReadNote, isTransientReadFailure, waitReads } from '../status-read-again.js';

export {
  CONNECT_INSTANCE_ASYNC_DEFAULTS,
  CONNECT_INSTANCE_ATTRIBUTE_TYPES,
} from './connect-instance-attributes.js';

const RESOURCE_TYPE = 'AWS::Connect::Instance';

function arnRegionOf(physicalId: string): string | undefined {
  if (!physicalId.startsWith('arn:')) return undefined;
  const region = physicalId.split(':')[3];
  return region ? region : undefined;
}

function attributesOf(
  instance: Instance | undefined,
  withoutStatus = false
): Record<string, unknown> {
  return definedAttributes({
    Id: instance?.Id,
    Arn: instance?.Arn,
    ServiceRole: instance?.ServiceRole,
    CreatedTime: instance?.CreatedTime?.toISOString(),
    InstanceStatus: withoutStatus ? undefined : instance?.InstanceStatus,
  });
}

/** A write, unlike a read, is not sent again after a lost connection. */
function isTransientWrite(error: unknown): boolean {
  return isThrottlingError(error) || isTransientServerError(error);
}

/**
 * SDK, not Cloud Control, for --no-wait: the instance accepts dependent calls long before it is
 * ACTIVE. Physical id is the ARN.
 */
export class ConnectInstanceProvider implements ResourceProvider {
  readonly resumingCreateTypes: ReadonlySet<string> = new Set(['AWS::Connect::Instance']);
  private client: ConnectClient | undefined;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('ConnectInstanceProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Connect::Instance',
      new Set(['IdentityManagementType', 'InstanceAlias', 'DirectoryId', 'Attributes', 'Tags']),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Connect::Instance',
      new Set(['IdentityManagementType', 'InstanceAlias', 'DirectoryId', 'Tags']),
    ],
  ]);

  instanceWait = {
    pollIntervalMs: 3_000,
    timeoutMs: 900_000,
    sleep: (ms: number): Promise<void> => deadlineSleep(ms),
  };
  private retryWait = (error: unknown): Promise<void> =>
    deadlineRetrySleep(this.instanceWait.pollIntervalMs, error, (ms) =>
      this.instanceWait.sleep(ms)
    );

  getClient(): ConnectClient {
    this.client ??= new ConnectClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
    return this.client;
  }

  private wrapMaskedError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error)) return build(mask(failure.detail));
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(failure.detail).message));
    return markRedactedCause(build(mask(failure.summary)));
  }

  private desiredAttributes(
    properties: Record<string, unknown>,
    logicalId: string,
    physicalId?: string
  ): Map<string, boolean> {
    const read = readAttributes(properties['Attributes']);
    const refuse = (what: string): never => {
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`Attributes of Connect instance ${logicalId} ${what}` +
            ` — the instance was not ${physicalId === undefined ? 'created' : 'updated'}`,
          RESOURCE_TYPE,
          logicalId,
          physicalId
        )
      );
    };
    if (read.container === 'absent') refuse('is required');
    if (read.container === 'malformed') refuse('must be an object');
    if (read.unknown.length > 0) {
      refuse(safeMsg`names members the type does not have: ${read.unknown.join(', ')}`);
    }
    if (read.malformed.length > 0) {
      refuse(safeMsg`must hold booleans, but ${read.malformed.join(', ')} does not`);
    }
    for (const key of CREATE_CALL_ATTRIBUTES) {
      if (!read.values.has(key)) refuse(safeMsg`must declare ${key}`);
    }
    return read.values;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    _context?: CreateContext
  ): void {
    this.createPreflight(logicalId, resourceType, properties);
  }

  private createPreflight(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>
  ) {
    const identityType = properties['IdentityManagementType'];
    if (typeof identityType !== 'string' || identityType === '') {
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`IdentityManagementType is required for Connect instance ${logicalId}`,
          resourceType,
          logicalId
        )
      );
    }
    const attributes = this.desiredAttributes(properties, logicalId);
    const tags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);

    const input: CreateInstanceCommandInput = {
      IdentityManagementType: identityType as DirectoryType,
      InboundCallsEnabled: attributes.get('InboundCalls') === true,
      OutboundCallsEnabled: attributes.get('OutboundCalls') === true,
    };
    const alias = readNameProperty({ properties } as ResourceImportInput, 'InstanceAlias');
    if (alias !== undefined) input.InstanceAlias = alias;
    if (typeof properties['DirectoryId'] === 'string' && properties['DirectoryId'] !== '') {
      input.DirectoryId = properties['DirectoryId'];
    }
    if (tags.length > 0) input.Tags = Object.fromEntries(tags.map((t) => [t.Key, t.Value]));
    return { input, alias, attributes };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    const { input, alias, attributes } = this.createPreflight(logicalId, resourceType, properties);

    // Memoised per logical id, so a retried create resends the same token and gets the same
    // instance.
    const createToken = acquireIdempotencyToken({ scope: 'CreateInstance', logicalId });
    input.ClientToken = createToken.value;

    this.logger.debug(mask(`Creating Connect instance ${logicalId}: ${alias ?? '(no alias)'}`));
    let arn: string | undefined;
    try {
      const response = await this.createInstance(input, alias, logicalId, mask);
      arn = response.Arn;
      if (!arn) {
        throw new ProvisioningError(
          safeMsg`CreateInstance returned no Arn for Connect instance ${logicalId}`,
          resourceType,
          logicalId
        );
      }
      reportCreatedResource(logicalId, resourceType, arn);
      const instanceId = response.Id ?? connectInstanceIdOf(arn);
      const deadline = this.deadline();
      const written = [...attributes].filter(([key]) => !CREATE_CALL_ATTRIBUTES.has(key));
      // Only a `false` for an async default can be overwritten by a late-landing default, so only
      // that waits for the defaults.
      const mustSettle = written.some(
        ([key, flag]) =>
          !flag &&
          CONNECT_INSTANCE_ASYNC_DEFAULTS.includes(
            CONNECT_INSTANCE_ATTRIBUTE_TYPES[key] as InstanceAttributeType
          )
      );
      let instance = await this.waitForInstance(
        instanceId,
        logicalId,
        mustSettle ? 'settled' : 'ready',
        deadline,
        mask
      );
      for (const [key, flag] of written) {
        await this.updateAttribute(instanceId, key, flag, deadline, logicalId, mask);
      }
      const noWait = process.env['CDKD_NO_WAIT'] === 'true';
      if (noWait) {
        this.logger.debug(
          mask(`Skipping the ACTIVE wait for Connect instance ${logicalId} (CDKD_NO_WAIT=true)`)
        );
        deferReadiness(logicalId, resourceType, arn, (signal) =>
          this.waitForInstance(instanceId, logicalId, 'active', this.deadline(), mask, signal)
        );
      } else {
        instance = await this.waitForInstance(instanceId, logicalId, 'active', deadline, mask);
        // A default landing late may have overwritten a write: re-read once ACTIVE.
        if (written.length > 0) {
          const live = await this.liveAttributes(instanceId, logicalId, deadline, mask);
          for (const [key, flag] of written) {
            if (live[key] === undefined || live[key] === flag) continue;
            this.logger.debug(
              mask(`Connect instance ${logicalId}: ${key} reverted, writing it again`)
            );
            await this.updateAttribute(instanceId, key, flag, deadline, logicalId, mask);
          }
        }
      }
      createToken.release();
      // Under --no-wait the status read would be stale for a later GetAtt, so leave it out.
      return {
        physicalId: arn,
        attributes: { ...attributesOf(instance, noWait), Id: instanceId, Arn: arn },
      };
    } catch (error) {
      if (isInterruptedWaitError(error)) throw error;
      const cause = error instanceof Error ? error : undefined;
      let thrown =
        error instanceof CdkdError && error instanceof ProvisioningError
          ? error
          : this.wrapMaskedError(
              mask,
              error,
              (text) =>
                new ProvisioningError(
                  `Failed to create Connect instance ${logicalId}: ${text}`,
                  resourceType,
                  logicalId,
                  arn,
                  cause
                )
            );
      if (arn !== undefined) {
        // Release the token once its instance is gone, or a retry is handed the deleted instance.
        thrown = await this.retireFailedCreate(thrown, logicalId, resourceType, arn, mask, () =>
          createToken.release()
        );
      }
      throw thrown;
    }
  }

  /**
   * A deleted instance's alias stays reserved for a few seconds: retry only while no listed
   * instance holds it.
   */
  private async createInstance(
    input: CreateInstanceCommandInput,
    alias: string | undefined,
    logicalId: string,
    mask: MaskerFn
  ): Promise<{ Id?: string | undefined; Arn?: string | undefined }> {
    const releaseDeadline = Date.now() + this.aliasReleaseWaitMs;
    const watch = startInterruptWatch(`Connect instance ${logicalId} alias release wait`);
    try {
      for (;;) {
        throwIfDeadlineExpired();
        try {
          return await this.getClient().send(new CreateInstanceCommand(input));
        } catch (error) {
          if (
            alias === undefined ||
            !(error instanceof InvalidRequestException) ||
            !/alias is already used/i.test(error.message) ||
            Date.now() >= releaseDeadline ||
            (await this.aliasIsListed(alias, mask))
          ) {
            throw error;
          }
          this.logger.debug(
            mask(`Connect instance ${logicalId}: alias ${alias} still being released, retrying`)
          );
          if (watch.isInterrupted()) throw watch.onInterrupted();
          await this.retryWait(error);
        }
      }
    } finally {
      watch.dispose();
    }
  }

  aliasReleaseWaitMs = 180_000;

  /** A failed listing answers true, so the create's own refusal is thrown. */
  private async aliasIsListed(alias: string, mask: MaskerFn): Promise<boolean> {
    try {
      let nextToken: string | undefined;
      do {
        const page = await this.getClient().send(
          new ListInstancesCommand({ NextToken: nextToken })
        );
        if (page.InstanceSummaryList?.some((s) => s.InstanceAlias === alias)) return true;
        nextToken = page.NextToken;
      } while (nextToken);
      return false;
    } catch (error) {
      this.logger.debug(
        mask(
          `ListInstances failed while checking alias ${alias}: ${describeAwsFailure(error).detail}`
        )
      );
      return true;
    }
  }

  /**
   * For ~20 s after create, DeleteInstance can answer not-found while the instance exists: retry
   * while DescribeInstance finds it.
   */
  private async deleteInstanceConfirmed(instanceId: string): Promise<'deleted' | 'gone'> {
    const deadline = this.deadline();
    const watch = startInterruptWatch(`Connect instance ${instanceId} delete`);
    try {
      for (;;) {
        throwIfDeadlineExpired();
        try {
          await this.getClient().send(new DeleteInstanceCommand({ InstanceId: instanceId }));
          return 'deleted';
        } catch (error) {
          if (!(error instanceof ResourceNotFoundException)) throw error;
          try {
            await this.getClient().send(new DescribeInstanceCommand({ InstanceId: instanceId }));
          } catch (describeError) {
            if (describeError instanceof ResourceNotFoundException) return 'gone';
            if (!isTransientReadFailure(describeError)) throw describeError;
          }
          if (Date.now() >= deadline) throw error;
          if (watch.isInterrupted()) throw watch.onInterrupted();
          await this.retryWait(error);
        }
      }
    } finally {
      watch.dispose();
    }
  }

  private deadline(): number {
    const timeoutMs = halfTimeoutWaitCapMs(RESOURCE_TYPE, this.instanceWait.timeoutMs);
    return Date.now() + timeoutMs;
  }

  private async retireFailedCreate(
    thrown: ProvisioningError,
    logicalId: string,
    resourceType: string,
    arn: string,
    mask: MaskerFn,
    onGone: () => void
  ): Promise<ProvisioningError> {
    try {
      await continueAfterDeadline(() => this.deleteInstanceConfirmed(connectInstanceIdOf(arn)));
      retractCreatedResource(logicalId, resourceType, arn);
      onGone();
      return thrown;
    } catch (cleanupError) {
      const failure = describeAwsFailure(cleanupError);
      this.logger.debug(
        mask(`Failed to delete Connect instance ${arn} after its create failed: ${failure.detail}`)
      );
      this.logger.warn(
        mask(
          safeMsg`Connect instance ${logicalId} (${arn}) was created but its create failed, and deleting it failed too (${failure.summary}). Delete it before the next deploy: aws connect delete-instance --instance-id ${connectInstanceIdOf(arn)}`
        )
      );
      return markCreatedBeforeFailure(thrown, logicalId, resourceType, arn);
    }
  }

  /**
   * A new instance answers 404 to dependent calls for its first 20-25 s, so not-found keeps
   * polling.
   */
  private async waitForInstance(
    instanceId: string,
    logicalId: string,
    until: 'ready' | 'settled' | 'active',
    deadline: number,
    mask: MaskerFn,
    signal?: AbortSignal
  ): Promise<Instance | undefined> {
    const { pollIntervalMs } = this.instanceWait;
    const sleep = (ms: number): Promise<void> =>
      abortableSleep(this.instanceWait.sleep, ms, signal);
    const watch = startInterruptWatch(`Connect instance ${logicalId} ${until} wait`);
    let instance: Instance | undefined;
    try {
      for (;;) {
        let ready = false;
        let unanswered: unknown;
        try {
          instance = (
            await this.getClient().send(new DescribeInstanceCommand({ InstanceId: instanceId }))
          ).Instance;
          const status = instance?.InstanceStatus;
          if (status === 'CREATION_FAILED') {
            const reason = instance?.StatusReason?.Message;
            if (reason) {
              this.logger.debug(
                mask(`Connect instance ${logicalId} entered CREATION_FAILED: ${reason}`)
              );
            }
            throw markNonRetryable(
              new ProvisioningError(
                safeMsg`Connect instance ${logicalId} entered CREATION_FAILED.` +
                  verbosePointerTail(),
                RESOURCE_TYPE,
                logicalId,
                instance?.Arn
              )
            );
          }
          if (status === 'ACTIVE') return instance;
          if (until === 'ready') {
            await this.getClient().send(
              new DescribeInstanceAttributeCommand({
                InstanceId: instanceId,
                AttributeType: 'INBOUND_CALLS',
              })
            );
            ready = true;
          } else if (until === 'settled') {
            const live = new Map(
              (await this.listAttributes(instanceId)).map((a) => [a.AttributeType, a.Value])
            );
            ready = CONNECT_INSTANCE_ASYNC_DEFAULTS.every((type) => live.get(type) === 'true');
          }
        } catch (error) {
          if (error instanceof ProvisioningError) throw error;
          if (isTransientReadFailure(error)) unanswered = error;
          else if (!(error instanceof ResourceNotFoundException) || Date.now() >= deadline) {
            throw error;
          }
          this.logger.debug(
            mask(
              `Connect instance ${instanceId}: not readable yet (${describeAwsFailure(error).summary})`
            )
          );
        }
        if (ready) return instance;
        if (Date.now() >= deadline) {
          throw markNonRetryable(
            new ProvisioningError(
              safeMsg`Connect instance ${logicalId} was still ${instance?.InstanceStatus ?? 'unreadable'} when its ${until === 'active' ? 'ACTIVE' : 'readiness'} wait ran out${failedReadNote(unanswered)}`,
              RESOURCE_TYPE,
              logicalId,
              instance?.Arn
            )
          );
        }
        if (watch.isInterrupted()) throw watch.onInterrupted();
        await sleep(pollIntervalMs);
      }
    } finally {
      watch.dispose();
    }
  }

  /** Failing here would delete the instance, so an unanswered read is sent again. */
  private async liveAttributes(
    instanceId: string,
    logicalId: string,
    deadline: number,
    mask: MaskerFn
  ): Promise<Record<string, boolean>> {
    const reads = waitReads(
      this.logger,
      `Connect instance ${logicalId}`,
      'ends-on-interrupt',
      mask
    );
    const watch = startInterruptWatch(`Connect instance ${logicalId} attributes read`);
    try {
      for (;;) {
        const list = await reads.next(() => this.listAttributes(instanceId));
        if (list !== undefined) return attributesFromList(list);
        if (Date.now() >= deadline) {
          throw markNonRetryable(
            new ProvisioningError(
              safeMsg`Connect instance ${logicalId}'s attributes could not be read back once it was ACTIVE${reads.note()}`,
              RESOURCE_TYPE,
              logicalId
            )
          );
        }
        if (watch.isInterrupted()) throw watch.onInterrupted();
        await this.instanceWait.sleep(this.instanceWait.pollIntervalMs);
      }
    } finally {
      watch.dispose();
    }
  }

  private async updateAttribute(
    instanceId: string,
    key: string,
    flag: boolean,
    deadline: number,
    logicalId: string,
    mask: MaskerFn
  ): Promise<void> {
    const attributeType = CONNECT_INSTANCE_ATTRIBUTE_TYPES[key] as InstanceAttributeType;
    for (;;) {
      throwIfDeadlineExpired();
      try {
        await this.getClient().send(
          new UpdateInstanceAttributeCommand({
            InstanceId: instanceId,
            AttributeType: attributeType,
            Value: String(flag),
          })
        );
        return;
      } catch (error) {
        if (!(error instanceof ResourceNotFoundException) && !isTransientWrite(error)) throw error;
        if (Date.now() >= deadline) throw error;
        this.logger.debug(mask(`Connect instance ${logicalId}: ${key} not writable yet, retrying`));
        await this.retryWait(error);
      }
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
      context?.expectedRegion ? await this.getClient().config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    const mask = maskerOrIdentity(context?.maskSecrets);
    const stateBorne = context?.replayingState === true || context?.desiredFromAwsReadback === true;

    let desired: Map<string, boolean>;
    let partial = false;
    try {
      desired = this.desiredAttributes(properties, logicalId, physicalId);
    } catch (error) {
      if (!stateBorne) throw error;
      desired = readAttributes(properties['Attributes']).values;
      partial = true;
      this.logger.warn(
        safeMsg`${logicalId} (${resourceType}): Attributes is not a block of booleans; only its usable members are applied.`
      );
    }
    const previous = readAttributes(previousProperties['Attributes']).values;
    const changed = [...desired].filter(([key, flag]) => previous.get(key) !== flag);
    const unsettled = context?.unsettledProperties?.has('Attributes') === true;
    // Removed members reset to false, as in CloudFormation, or to the pre-deploy reading on
    // rollback; never on a partial read or `drift --revert`.
    const resets =
      partial || context?.desiredFromAwsReadback === true
        ? []
        : removedAttributeResets(
            previous,
            desired,
            context?.replayingState === true
              ? { restoredObservedProperties: context.restoredObservedProperties }
              : undefined,
            (keys) =>
              this.logger.warn(
                safeMsg`${logicalId} (${resourceType}): the restored Attributes does not declare ${keys.join(', ')} and cdkd recorded no usable pre-deploy reading of it, so the value the failed deploy set stays. Declare it to set it.`
              )
          );
    const toWrite = [...(unsettled ? desired : changed), ...resets];

    const desiredTags = refuseMalformedDesiredTags(
      properties['Tags'],
      resourceType,
      logicalId,
      physicalId
    );
    const recordedPlan = planTagDiff(previousProperties['Tags'], desiredTags);
    const plan =
      context?.unsettledProperties?.has('Tags') === true
        ? { ...recordedPlan, set: planTagDiff([], desiredTags).set }
        : recordedPlan;
    const warning = tagPlanWarning(plan, resourceType, logicalId);
    if (warning) this.logger.warn(warning);

    const instanceId = connectInstanceIdOf(physicalId);
    try {
      if (toWrite.length > 0) {
        context?.markUnsettled?.('Attributes');
        this.logger.debug(mask(`Updating Connect instance ${logicalId} attributes: ${physicalId}`));
        // The deadline is now on purpose: a not-found here means the instance is gone.
        for (const [key, flag] of toWrite) {
          await this.updateAttribute(instanceId, key, flag, Date.now(), logicalId, mask);
          // Mark only after a successful write: a retry restores only members written here.
          context?.markAttempted?.('Attributes', [key]);
        }
      }
      if (plan.remove.length > 0 || plan.set.size > 0) {
        context?.markUnsettled?.('Tags');
        if (plan.remove.length > 0) {
          await this.getClient().send(
            new UntagResourceCommand({ resourceArn: physicalId, tagKeys: plan.remove })
          );
        }
        if (plan.set.size > 0) {
          await this.getClient().send(
            new TagResourceCommand({ resourceArn: physicalId, tags: Object.fromEntries(plan.set) })
          );
        }
      }
      return { physicalId, wasReplaced: false };
    } catch (error) {
      if (error instanceof CdkdError || isInterruptedWaitError(error)) throw error;
      if (error instanceof ResourceNotFoundException) {
        assertRegionMatch(
          await this.getClient().config.region(),
          context?.expectedRegion ?? arnRegionOf(physicalId),
          resourceType,
          logicalId,
          physicalId
        );
      }
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapMaskedError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update Connect instance ${logicalId}: ${text}`,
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
    this.logger.debug(safeMsg`Deleting Connect instance ${logicalId}: ${physicalId}`);
    const mask = maskerOrIdentity(context?.maskSecrets);
    let outcome: 'deleted' | 'gone';
    try {
      outcome = await this.deleteInstanceConfirmed(connectInstanceIdOf(physicalId));
    } catch (error) {
      if (isInterruptedWaitError(error)) throw error;
      const cause = error instanceof Error ? error : undefined;
      const failure = this.wrapMaskedError(
        mask,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete Connect instance ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(failure)
        : failure;
    }
    if (outcome === 'gone') {
      // A client in another region than the ARN or record answers 404 for a live instance.
      assertRegionMatch(
        await this.getClient().config.region(),
        context?.expectedRegion ?? arnRegionOf(physicalId),
        resourceType,
        logicalId,
        physicalId
      );
      this.logger.debug(safeMsg`Connect instance ${physicalId} does not exist, skipping`);
    }
  }

  private async listAttributes(
    instanceId: string
  ): Promise<Array<{ AttributeType?: string | undefined; Value?: string | undefined }>> {
    const list: Array<{ AttributeType?: string | undefined; Value?: string | undefined }> = [];
    let nextToken: string | undefined;
    do {
      const page = await this.getClient().send(
        new ListInstanceAttributesCommand({ InstanceId: instanceId, NextToken: nextToken })
      );
      list.push(...(page.Attributes ?? []));
      nextToken = page.NextToken;
    } while (nextToken);
    return list;
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'Arn') return physicalId;
    if (attributeName === 'Id') return connectInstanceIdOf(physicalId);
    const resp = await this.getClient().send(
      new DescribeInstanceCommand({ InstanceId: connectInstanceIdOf(physicalId) })
    );
    return attributesOf(resp.Instance)[attributeName];
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return INSTANCE_READBACK_KEYS;
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const instanceId = connectInstanceIdOf(physicalId);
    try {
      const instance = (
        await this.getClient().send(new DescribeInstanceCommand({ InstanceId: instanceId }))
      ).Instance;
      if (!instance) return RESOURCE_NOT_FOUND;
      const list = await this.listAttributes(instanceId);
      const result: Record<string, unknown> = {};
      if (instance.IdentityManagementType !== undefined) {
        result['IdentityManagementType'] = instance.IdentityManagementType;
      }
      if (instance.InstanceAlias !== undefined) result['InstanceAlias'] = instance.InstanceAlias;
      result['Attributes'] = attributesFromList(list);
      result['Tags'] = normalizeAwsTagsToCfn(instance.Tags);
      return result;
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }
  }

  /**
   * Keep `Attributes` narrowed: with the full readback, every member the template omits would be
   * reset to false.
   */
  async readUnsettled(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>,
    desiredProperties?: Record<string, unknown>,
    attemptedItems?: ReadonlyMap<string, ReadonlySet<string>>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const live = await this.readCurrentState(physicalId, logicalId, resourceType);
    if (live === RESOURCE_NOT_FOUND || live === undefined || !names.has('Attributes')) return live;
    return {
      ...live,
      Attributes: projectUnsettledAttributes(
        live['Attributes'],
        recordedProperties?.['Attributes'],
        desiredProperties?.['Attributes'],
        attemptedItems?.get('Attributes')
      ),
    };
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    if (input.knownPhysicalId) {
      try {
        const instance = (
          await this.getClient().send(
            new DescribeInstanceCommand({ InstanceId: connectInstanceIdOf(input.knownPhysicalId) })
          )
        ).Instance;
        if (!instance?.Arn) return null;
        return { physicalId: instance.Arn, attributes: attributesOf(instance) };
      } catch (err) {
        if (err instanceof ResourceNotFoundException) return null;
        throw err;
      }
    }
    const alias = readNameProperty(input, 'InstanceAlias');
    if (alias === undefined) return null;
    let nextToken: string | undefined;
    do {
      const page = await this.getClient().send(new ListInstancesCommand({ NextToken: nextToken }));
      const match = page.InstanceSummaryList?.find((s) => s.InstanceAlias === alias);
      if (match?.Arn) {
        return {
          physicalId: match.Arn,
          attributes: definedAttributes({
            Id: match.Id,
            Arn: match.Arn,
            ServiceRole: match.ServiceRole,
            CreatedTime: match.CreatedTime?.toISOString(),
            InstanceStatus: match.InstanceStatus,
          }),
        };
      }
      nextToken = page.NextToken;
    } while (nextToken);
    return null;
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== RESOURCE_TYPE) return undefined;
    if (!arnInRegion(physicalId, 'connect', context.expectedRegion, /^instance\/[\da-f-]{36}$/)) {
      return undefined;
    }
    const client = this.getClient();
    return readAbsenceInRegion(
      client,
      context.expectedRegion,
      async () => {
        const id = connectInstanceIdOf(physicalId);
        const arn = (await client.send(new DescribeInstanceCommand({ InstanceId: id }))).Instance
          ?.Arn;
        return arn === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'ResourceNotFoundException')
    );
  }
}
