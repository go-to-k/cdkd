import {
  EMRClient,
  AddInstanceGroupsCommand,
  ModifyInstanceGroupsCommand,
  ListInstanceGroupsCommand,
  PutAutoScalingPolicyCommand,
  RemoveAutoScalingPolicyCommand,
  InvalidRequestException,
  type InstanceGroup,
  type InstanceGroupConfig,
  type InstanceGroupState,
  type InstanceRoleType,
  type AddInstanceGroupsCommandOutput,
} from '@aws-sdk/client-emr';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { deployReplaceCommand } from '../../utils/pasteable-command.js';
import { describeAwsFailure, describeAwsStatusReason } from '../../utils/aws-failure-text.js';
import { ProvisioningError, ResourceUpdateNotSupportedError } from '../../utils/error-handler.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { toSdkConfigurations, toSdkInstanceGroupAutoScalingPolicy } from '../emr-configuration.js';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import { createMaskedLogSinks, maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import {
  collectOrphanIds,
  orphanCommandRegionArg,
  reportPossibleOrphans,
} from './orphan-report.js';
import {
  AmbiguousCreateLatch,
  RecentIdSet,
  isInsideWindow,
  replayedSendWindow,
  withoutServerErrorRetries,
  type AmbiguousCreateWindow,
} from './ambiguous-create.js';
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
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import { unchangedBehindSecretReference } from '../secret-reference-immutable.js';
import { safeMsg } from '../../utils/display-safe.js';
import { removeScalingPolicyForDelete } from './emr-instance-group-config/remove-scaling-policy.js';
import {
  canonicalizeGroupDriftProperties,
  getGroupReadbackKeys,
  importImpl,
  readCurrentState as readGroupState,
} from './emr-instance-group-config/read-state.js';
import { findGroupForPoll } from './emr-instance-group-config/find-group.js';
import { createPreflight } from './emr-instance-group-config/create-preflight.js';
import {
  scalingPolicyWaitBudget,
  waitForAutoScalingPolicySettled,
} from './emr-instance-group-config/scaling-policy-wait.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../created-resource-sink.js';
import {
  markNonRetryable,
  markRedactedCause,
  relayedNameCollision,
} from '../../deployment/retryable-errors.js';
import { rethrowIfThrottled } from '../../deployment/guard-read-retry.js';
import { sdkWaitCapMs } from '../resource-timeout-registry.js';
import { continueAfterDeadline, deadlineSleep } from '../../deployment/resource-deadline.js';
import { failedReadNote, type FailedReads } from '../status-read-again.js';

const DEFAULT_MAX_WAIT_MS = 60 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 15_000;

const READY_STATES: ReadonlySet<InstanceGroupState> = new Set<InstanceGroupState>(['RUNNING']);

const FAILED_STATES: ReadonlySet<InstanceGroupState> = new Set<InstanceGroupState>([
  'ARRESTED',
  'ENDED',
  'SUSPENDED',
  'TERMINATED',
]);

const toNumber = (v: unknown): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isNaN(n) ? undefined : n;
};

const jsonEqual = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * AddInstanceGroups has no idempotency token. Module-scoped because one process can build several
 * provider instances.
 */
const addInstanceGroupsLatch = new AmbiguousCreateLatch('emr:AddInstanceGroups');
const groupsCreatedByThisProcess = new RecentIdSet();

export function resetEMRInstanceGroupCreateRetryStateForTests(): void {
  addInstanceGroupsLatch.resetForTests();
  groupsCreatedByThisProcess.resetForTests();
}

const MOVING_GROUP_STATES: ReadonlySet<string> = new Set([
  'PROVISIONING',
  'BOOTSTRAPPING',
  'RESIZING',
  'RECONFIGURING',
]);

/**
 * No `isSameResource` on purpose: with no group delete API, `'different'` would drop a journaled
 * group that stays in its cluster.
 */
export class EMRInstanceGroupConfigProvider implements ResourceProvider {
  private client: EMRClient | undefined;
  private createClient: EMRClient | undefined;
  private readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('EMRInstanceGroupConfigProvider');

  private readonly pollIntervalMs: number;
  private readonly maxWaitMs: number;

  constructor(options?: { pollIntervalMs?: number; maxWaitMs?: number }) {
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxWaitMs = options?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  }

  /**
   * Status reasons can name role ARNs: keep them out of the message. `build` runs twice and must
   * pass `cause`.
   */
  private wrapStatusReasonError(
    mask: MaskerFn | undefined,
    reason: { code?: string | undefined; message?: string | undefined } | undefined,
    fallback: string,
    build: (text: string, cause: Error | undefined) => ProvisioningError
  ): ProvisioningError {
    const text = describeAwsStatusReason(reason, fallback);
    if (!text.redacted) return build(text.detail, undefined);
    const m = maskerOrIdentity(mask);
    const cause = new Error(text.detail);
    this.logger.debug(m(build(m(text.detail), cause).message));
    return markRedactedCause(build(m(text.summary), cause));
  }

  // Persisted message: withhold AWS text (it can name role ARNs). `build` runs twice and must pass
  // `error` as `cause`.
  private wrapCaughtError(
    mask: MaskerFn | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!(error instanceof Error) || !failure.redacted) return build(failure.detail);
    const m = maskerOrIdentity(mask);
    this.logger.debug(m(build(m(failure.detail)).message));
    return markRedactedCause(build(`${m(failure.summary)}${relayedNameCollision(failure.detail)}`));
  }

  private cleanupFailureText(head: string, error: unknown, mask: MaskerFn | undefined): string {
    const m = maskerOrIdentity(mask);
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return m(failure.detail);
    this.logger.debug(m(`${head}${m(failure.detail)}`));
    return m(failure.summary);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::EMR::InstanceGroupConfig',
      new Set([
        'AutoScalingPolicy',
        'BidPrice',
        'Configurations',
        'CustomAmiId',
        'EbsConfiguration',
        'InstanceCount',
        'InstanceRole',
        'InstanceType',
        'JobFlowId',
        'Market',
        'Name',
      ]),
    ],
  ]);

  getClient(): EMRClient {
    if (!this.client) {
      this.client = new EMRClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    }
    return this.client;
  }

  private getCreateClient(): EMRClient {
    if (!this.createClient) {
      this.createClient = withoutServerErrorRetries(
        new EMRClient({
          ...ambientClientDefaults(),
          ...(this.providerRegion ? { region: this.providerRegion } : {}),
        })
      );
    }
    return this.createClient;
  }

  getMinResourceTimeoutMs(): number {
    // Poll ceiling plus one interval, so the internal wait times out before the engine's
    // non-cancelling deadline.
    return this.maxWaitMs + this.pollIntervalMs;
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): string {
    return createPreflight(logicalId, resourceType, properties, context);
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const jobFlowId = createPreflight(logicalId, resourceType, properties, context);

    this.logger.debug(`Adding EMR instance group ${logicalId} to cluster ${jobFlowId}`);

    let createdGroupId: string | undefined;
    try {
      const group = this.toInstanceGroupConfig(properties);
      // Only TASK groups can be duplicated: a cluster holds at most one MASTER and one CORE.
      const reportOrphans = async (lookupWindow: AmbiguousCreateWindow): Promise<void> => {
        const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
        const aws = pasteableAwsCommand(log.mask);
        const regionArg = await orphanCommandRegionArg(this.getClient(), aws);
        const name = group.Name;
        await reportPossibleOrphans(logicalId, lookupWindow, log, {
          action: 'AddInstanceGroups',
          service: 'EMR',
          listAction: 'ListInstanceGroups',
          subject: `a TASK instance group${name !== undefined ? ` named ${log.value(name)}` : ''} in cluster ${log.value(jobFlowId)}`,
          noun: 'TASK instance group(s)',
          list: () =>
            collectOrphanIds(
              async (marker) => {
                const page = await this.getClient().send(
                  new ListInstanceGroupsCommand({
                    ClusterId: jobFlowId,
                    ...(marker && { Marker: marker }),
                  })
                );
                return { items: page.InstanceGroups ?? [], next: page.Marker };
              },
              (item) =>
                item.Id &&
                item.InstanceGroupType === 'TASK' &&
                (name === undefined || item.Name === name) &&
                isInsideWindow(item.Status?.Timeline?.CreationDateTime, lookupWindow) &&
                !groupsCreatedByThisProcess.has(item.Id)
                  ? item.Id
                  : undefined
            ),
          inspect: () =>
            aws`aws emr list-instance-groups --cluster-id ${jobFlowId}${regionArg}`.render(),
          remove: (id) =>
            aws`aws emr modify-instance-groups --cluster-id ${jobFlowId} --instance-groups InstanceGroupId=${id},InstanceCount=0${regionArg}`.render(),
          removeVerb:
            'scale it to zero, which releases its instances (EMR has no call that removes an instance group; it ends with its cluster)',
        });
      };
      const orphanWindow = addInstanceGroupsLatch.take(logicalId);
      if (orphanWindow !== undefined && group.InstanceRole === 'TASK') {
        await reportOrphans(orphanWindow);
      }
      const attemptStartMs = Date.now();
      let response: AddInstanceGroupsCommandOutput;
      try {
        response = await this.getCreateClient().send(
          new AddInstanceGroupsCommand({
            JobFlowId: jobFlowId,
            InstanceGroups: [group],
          })
        );
      } catch (error) {
        addInstanceGroupsLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
        throw error;
      }
      const groupId = response.InstanceGroupIds?.[0];
      if (groupId) groupsCreatedByThisProcess.add(groupId);
      // Record the id before the lookup below, so a throw there still marks the group created.
      createdGroupId = groupId;
      reportCreatedResource(logicalId, resourceType, groupId ?? '');
      const replayWindow = replayedSendWindow(response, attemptStartMs);
      if (replayWindow !== undefined && group.InstanceRole === 'TASK') {
        await reportOrphans(replayWindow);
      }
      if (!groupId) {
        throw new ProvisioningError(
          `EMR AddInstanceGroups for ${logicalId} returned no instance group id`,
          resourceType,
          logicalId
        );
      }

      await this.waitForGroupReady(
        jobFlowId,
        groupId,
        logicalId,
        resourceType,
        toNumber(properties['InstanceCount']) ?? 0,
        false,
        context?.maskSecrets
      );
      if (group.AutoScalingPolicy !== undefined) {
        await this.waitForAutoScalingPolicySettled(
          jobFlowId,
          groupId,
          logicalId,
          resourceType,
          context?.maskSecrets,
          scalingPolicyWaitBudget(this.maxWaitMs)
        );
      }

      this.logger.debug(`Successfully added EMR instance group ${logicalId}: ${groupId}`);
      return { physicalId: groupId, attributes: { Id: groupId, InstanceGroupId: groupId } };
    } catch (error) {
      const thrown =
        error instanceof ProvisioningError
          ? error
          : this.wrapCaughtError(
              context?.maskSecrets,
              error,
              (text) =>
                new ProvisioningError(
                  `Failed to add EMR instance group ${logicalId}: ${text}`,
                  resourceType,
                  logicalId,
                  undefined,
                  error instanceof Error ? error : undefined
                )
            );
      // EMR has no group delete: scale a failed TASK group to 0 so it bills nothing; MASTER / CORE
      // cannot be scaled to 0.
      let leftBehindGroupId = createdGroupId;
      if (leftBehindGroupId && properties['InstanceRole'] === 'TASK') {
        const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
        try {
          const leftBehindGroupIdNow = leftBehindGroupId;
          await continueAfterDeadline(async () => {
            await this.getClient().send(
              new ModifyInstanceGroupsCommand({
                ClusterId: jobFlowId,
                InstanceGroups: [{ InstanceGroupId: leftBehindGroupIdNow, InstanceCount: 0 }],
              })
            );
            log.warn(
              safeMsg`Scaled partially-created EMR TASK instance group ${logicalId} (${leftBehindGroupIdNow}) to 0; EMR has no delete API, so the empty group stays on cluster ${log.value(jobFlowId)} until it terminates`
            );
            retractCreatedResource(logicalId, resourceType, leftBehindGroupIdNow);
            leftBehindGroupId = undefined;
          });
        } catch (cleanupError) {
          const cleanupHead = safeMsg`Failed to scale partially-created EMR TASK instance group ${logicalId} (${leftBehindGroupId}) to 0: `;
          log.warn(
            safeMsg`${cleanupHead}${this.cleanupFailureText(cleanupHead, cleanupError, log.mask)} — its instances are released when the parent cluster terminates`
          );
        }
      }
      if (leftBehindGroupId) {
        markCreatedBeforeFailure(thrown, logicalId, resourceType, leftBehindGroupId);
        // Non-retryable: AddInstanceGroups sends no token, so a retry would add another group.
        markNonRetryable(thrown);
      }
      throw thrown;
    }
  }

  private toInstanceGroupConfig(properties: Record<string, unknown>): InstanceGroupConfig {
    return {
      InstanceRole: properties['InstanceRole'] as InstanceRoleType,
      InstanceType: properties['InstanceType'] as string,
      InstanceCount: toNumber(properties['InstanceCount']) as number,
      Name: properties['Name'] as string | undefined,
      Market: properties['Market'] as import('@aws-sdk/client-emr').MarketType | undefined,
      BidPrice: properties['BidPrice'] as string | undefined,
      Configurations: toSdkConfigurations(properties['Configurations']),
      EbsConfiguration: properties['EbsConfiguration'] as
        | import('@aws-sdk/client-emr').EbsConfiguration
        | undefined,
      // EMR refuses a rule's Action.Market on instance groups; the conversion drops it.
      AutoScalingPolicy: toSdkInstanceGroupAutoScalingPolicy(properties['AutoScalingPolicy']),
      CustomAmiId: properties['CustomAmiId'] as string | undefined,
    };
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    const changed = (key: string): boolean => !jsonEqual(properties[key], previousProperties[key]);

    // A secret-derived `Name` recorded as `{{resolve:...}}` arrives resolved and is no change.
    const MUTABLE = new Set(['InstanceCount', 'AutoScalingPolicy']);
    for (const key of Object.keys({ ...properties, ...previousProperties })) {
      if (!changed(key)) continue;
      if (
        !MUTABLE.has(key) &&
        // `JobFlowId` addresses the calls by desired value, so never exempt it: a rotated secret
        // would reach another cluster.
        (key === 'JobFlowId' ||
          !(await unchangedBehindSecretReference({
            resourceType,
            key,
            desired: properties[key],
            previous: previousProperties[key],
            maskSecrets: context?.maskSecrets,
          })))
      ) {
        throw new ResourceUpdateNotSupportedError(
          resourceType,
          logicalId,
          `AWS EMR InstanceGroupConfig ${key} is immutable on AWS — it is fixed when the instance group is created. Re-deploy with ${deployReplaceCommand()}, or destroy + redeploy the stack.`
        );
      }
    }

    const instanceCountChanged = changed('InstanceCount');
    // Compare as sent, so a change to Action.Market alone re-sends no identical Put.
    const autoScalingChanged = !jsonEqual(
      toSdkInstanceGroupAutoScalingPolicy(properties['AutoScalingPolicy']),
      toSdkInstanceGroupAutoScalingPolicy(previousProperties['AutoScalingPolicy'])
    );

    if (!instanceCountChanged && !autoScalingChanged) {
      this.logger.debug(`No mutable diff for EMR instance group ${logicalId}, skipping update`);
      return {
        physicalId,
        wasReplaced: false,
        attributes: { Id: physicalId, InstanceGroupId: physicalId },
      };
    }

    const jobFlowId = properties['JobFlowId'] as string | undefined;
    this.logger.debug(`Updating EMR instance group ${logicalId}: ${physicalId}`);

    try {
      if (instanceCountChanged) {
        context?.markUnsettled?.('InstanceCount');
        await this.getClient().send(
          new ModifyInstanceGroupsCommand({
            ...(jobFlowId && { ClusterId: jobFlowId }),
            InstanceGroups: [
              {
                InstanceGroupId: physicalId,
                // `?? 0` must match the waited-for count: omitting InstanceCount would leave the
                // wait polling for 0 until timeout.
                InstanceCount: toNumber(properties['InstanceCount']) ?? 0,
              },
            ],
          })
        );
        // Right after ModifyInstanceGroups the group still reads RUNNING, so wait on the instance
        // count, not State alone.
        if (jobFlowId) {
          await this.waitForGroupReady(
            jobFlowId,
            physicalId,
            logicalId,
            resourceType,
            toNumber(properties['InstanceCount']) ?? 0,
            true,
            context?.maskSecrets
          );
        }
      }

      if (autoScalingChanged) {
        if (!jobFlowId) {
          throw new ProvisioningError(
            `EMR InstanceGroupConfig ${logicalId} AutoScalingPolicy update needs JobFlowId (the cluster id), which is absent`,
            resourceType,
            logicalId,
            physicalId
          );
        }
        const policy = toSdkInstanceGroupAutoScalingPolicy(properties['AutoScalingPolicy']);
        context?.markUnsettled?.('AutoScalingPolicy');
        if (policy) {
          const put = await this.getClient().send(
            new PutAutoScalingPolicyCommand({
              ClusterId: jobFlowId,
              InstanceGroupId: physicalId,
              AutoScalingPolicy: policy,
            })
          );
          const answered = put.AutoScalingPolicy?.Status?.State;
          await this.waitForAutoScalingPolicySettled(
            jobFlowId,
            physicalId,
            logicalId,
            resourceType,
            context?.maskSecrets,
            {
              ...scalingPolicyWaitBudget(this.maxWaitMs),
              ...(answered !== undefined ? { answeredState: answered } : {}),
            }
          );
        } else {
          // DETACHING -> DETACHED is deliberately not waited on.
          await this.getClient().send(
            new RemoveAutoScalingPolicyCommand({
              ClusterId: jobFlowId,
              InstanceGroupId: physicalId,
            })
          );
        }
      }

      this.logger.debug(`Successfully updated EMR instance group ${logicalId}`);
      return {
        physicalId,
        wasReplaced: false,
        attributes: { Id: physicalId, InstanceGroupId: physicalId },
      };
    } catch (error) {
      if (error instanceof ProvisioningError || error instanceof ResourceUpdateNotSupportedError) {
        throw error;
      }
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update EMR instance group ${logicalId}: ${text}`,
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
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    const role = properties?.['InstanceRole'] as string | undefined;
    const jobFlowId = properties?.['JobFlowId'] as string | undefined;

    // A redacted JobFlowId names no cluster, so skip the best-effort scale-to-0.
    if (role === 'TASK' && jobFlowId && isRedactedRecordedValue(jobFlowId)) {
      this.logger.warn(
        safeMsg`EMR instance group ${logicalId}: JobFlowId is redacted in state, so the ` +
          `best-effort scale-to-0 was not attempted — its instances are released when the ` +
          `parent cluster terminates`
      );
    } else if (role === 'TASK' && jobFlowId) {
      if (properties?.['AutoScalingPolicy'] !== undefined) {
        try {
          await removeScalingPolicyForDelete(this.getClient(), jobFlowId, physicalId);
        } catch (error) {
          if (error instanceof InvalidRequestException) {
            this.logger.debug(
              safeMsg`EMR instance group ${physicalId} policy removal skipped (cluster/group gone)`
            );
          } else {
            const head = safeMsg`Removing the automatic scaling policy of EMR instance group ${physicalId} failed: `;
            const text = this.cleanupFailureText(head, error, context?.maskSecrets);
            this.logger.warn(maskerOrIdentity(context?.maskSecrets)(safeMsg`${head}${text}`));
          }
        }
      }
      try {
        await this.getClient().send(
          new ModifyInstanceGroupsCommand({
            ClusterId: jobFlowId,
            InstanceGroups: [{ InstanceGroupId: physicalId, InstanceCount: 0 }],
          })
        );
        this.logger.debug(
          `Scaled EMR TASK instance group ${physicalId} to 0 to release its instances (no standalone delete API exists)`
        );
      } catch (error) {
        if (error instanceof InvalidRequestException) {
          const clientRegion = await this.getClient().config.region();
          assertRegionMatch(
            clientRegion,
            context?.expectedRegion,
            resourceType,
            logicalId,
            physicalId
          );
          this.logger.debug(
            `EMR instance group ${physicalId} scale-to-0 skipped (cluster/group gone): ${error.message}`
          );
        } else {
          const head = `Best-effort scale-to-0 of EMR instance group ${physicalId} failed: `;
          this.logger.warn(
            maskerOrIdentity(context?.maskSecrets)(
              `${head}${this.cleanupFailureText(head, error, context?.maskSecrets)} — its instances are released when the parent cluster terminates`
            )
          );
        }
      }
      return;
    }

    this.logger.debug(
      `EMR instance group ${physicalId} (role ${role ?? 'unknown'}) has no standalone delete API; ` +
        `its instances are released when the parent cluster terminates. Removing cdkd state only.`
    );
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    // The CFn schema renamed `Id` to `InstanceGroupId`; older aws-cdk-lib templates still read
    // `Id`.
    if (attributeName === 'Id' || attributeName === 'InstanceGroupId') return physicalId;
    return undefined;
  }

  /**
   * A resize's first polls show stale RUNNING/SUSPENDED: ignore failed states until the state
   * changes; enforce them on create.
   */
  private async waitForGroupReady(
    clusterId: string,
    groupId: string,
    logicalId: string,
    resourceType: string,
    expectedCount: number,
    toleratesStaleFailedState = false,
    mask?: MaskerFn
  ): Promise<void> {
    const startTime = Date.now();
    const transientState: FailedReads = { count: 0 };
    let initialState: InstanceGroupState | undefined;
    let hasLeftInitialState = false;
    const capMs = sdkWaitCapMs('AWS::EMR::InstanceGroupConfig', this.maxWaitMs);
    while (Date.now() - startTime < capMs) {
      const group = await this.findGroupForPoll(clusterId, groupId, transientState);
      const state = group?.Status?.State;

      if (state) {
        if (initialState === undefined) initialState = state;
        else if (state !== initialState) hasLeftInitialState = true;
      }

      if (state && READY_STATES.has(state) && group?.RunningInstanceCount === expectedCount) {
        return;
      }

      const enforceFailedStates = !toleratesStaleFailedState || hasLeftInitialState;
      if (state && enforceFailedStates && FAILED_STATES.has(state)) {
        const reason = group?.Status?.StateChangeReason;
        throw this.wrapStatusReasonError(
          mask,
          { code: reason?.Code, message: reason?.Message },
          'no state-change reason reported',
          (text, cause) =>
            new ProvisioningError(
              `EMR instance group ${groupId} entered failed state ${state}: ${text}`,
              resourceType,
              logicalId,
              groupId,
              cause
            )
        );
      }

      if (state && !enforceFailedStates && FAILED_STATES.has(state)) {
        this.logger.debug(
          `EMR instance group ${groupId} still reads ${state} from before the resize; ` +
            `waiting for it to leave that state before treating it as failed`
        );
      }

      this.logger.debug(
        `EMR instance group ${groupId} state: ${state ?? 'unknown'}, running ${
          group?.RunningInstanceCount ?? '?'
        }/${expectedCount}, waiting...`
      );
      await deadlineSleep(this.pollIntervalMs);
    }
    throw new ProvisioningError(
      `Timed out waiting for EMR instance group ${groupId} to reach RUNNING with ${expectedCount} instance(s) (${Math.round(capMs / 60000)} min)${failedReadNote(transientState.error)}`,
      resourceType,
      logicalId,
      groupId
    );
  }

  canonicalizeDriftProperties = canonicalizeGroupDriftProperties;
  canonicalizeUnsettledProperties = canonicalizeGroupDriftProperties;
  getDriftReadbackKeys = getGroupReadbackKeys;

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readGroupState.call(this, physicalId, resourceType, properties);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  async readUnsettled(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    _names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | undefined> {
    const jobFlowId = recordedProperties?.['JobFlowId'];
    if (typeof jobFlowId !== 'string' || jobFlowId === '') {
      throw new ProvisioningError(
        `EMR InstanceGroupConfig ${logicalId} has no JobFlowId (the cluster id) recorded, so cdkd cannot read the group to converge what an earlier failed update left unsettled`,
        resourceType,
        logicalId,
        physicalId
      );
    }
    const group = await this.findGroupForPoll(jobFlowId, physicalId, { count: 0 }, 0);
    if (group === undefined) return undefined;
    return {
      ...(group.RunningInstanceCount !== undefined && {
        InstanceCount: group.RunningInstanceCount,
      }),
      ...(group.AutoScalingPolicy !== undefined && { AutoScalingPolicy: group.AutoScalingPolicy }),
    };
  }

  /**
   * SUSPENDED and ARRESTED are not "in transition": the update must run to re-send the resize and
   * recover.
   */
  async unsettledInTransition(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>
  ): Promise<ReadonlySet<string>> {
    if (!names.has('InstanceCount')) return new Set();
    const jobFlowId = recordedProperties?.['JobFlowId'];
    if (typeof jobFlowId !== 'string' || jobFlowId === '') return new Set();
    try {
      const group = await this.findGroupForPoll(jobFlowId, physicalId, { count: 0 }, 0);
      const state = group?.Status?.State;
      return state !== undefined && MOVING_GROUP_STATES.has(state)
        ? new Set(['InstanceCount'])
        : new Set();
    } catch (error) {
      rethrowIfThrottled(error);
      return new Set(['InstanceCount']);
    }
  }

  waitForAutoScalingPolicySettled(
    ...args: Parameters<typeof waitForAutoScalingPolicySettled>
  ): ReturnType<typeof waitForAutoScalingPolicySettled> {
    return waitForAutoScalingPolicySettled.call(this, ...args);
  }

  findGroupForPoll(
    clusterId: string,
    groupId: string,
    transientState: FailedReads,
    maxConsecutiveTransient?: number
  ): Promise<InstanceGroup | undefined> {
    return findGroupForPoll.call(this, clusterId, groupId, transientState, maxConsecutiveTransient);
  }
}
