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

/**
 * Default polling budget for an instance group reaching RUNNING. Adding a
 * group to an already-WAITING cluster provisions + bootstraps its EC2
 * instances (typically 2-6 minutes); a resize settles faster. Reuse the
 * EMR Cluster provider's 1-hour ceiling, inside the per-resource deadline.
 */
const DEFAULT_MAX_WAIT_MS = 60 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 15_000;

/** Instance-group state that means "the group is up and idle/serving". */
const READY_STATES: ReadonlySet<InstanceGroupState> = new Set<InstanceGroupState>(['RUNNING']);

/**
 * Instance-group states that mean "the group will never reach the requested
 * size" — a hard error during a create/resize wait.
 *
 * `ARRESTED` means the group failed to provision; `TERMINATED`/`ENDED` mean it
 * is gone. `SUSPENDED` means a resize could not complete: the existing
 * instances keep running but AWS can no longer add or remove any, so the wait
 * would poll to the full `maxWaitMs` timeout instead of failing fast with the
 * service's own state-change reason — the exact defect fixed on the
 * instance-fleet side in issue #1092 item 2, which applies verbatim here.
 */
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
 * Retry-safety state for `AddInstanceGroups`, which mints the instance group id and
 * carries no idempotency token (issue
 * [#2080](https://github.com/go-to-k/cdkd/issues/2080)); see
 * `orphan-report.ts`. Module-scoped: a provider instance is per
 * registry, and one process can build several.
 */
const addInstanceGroupsLatch = new AmbiguousCreateLatch('emr:AddInstanceGroups');
/** Instance groups this process created and recorded, never reported as orphan candidates. */
const groupsCreatedByThisProcess = new RecentIdSet();

/** Reset the module-scoped retry-safety state. TEST-ONLY. */
export function resetEMRInstanceGroupCreateRetryStateForTests(): void {
  addInstanceGroupsLatch.resetForTests();
  groupsCreatedByThisProcess.resetForTests();
}

/** go-to-k/cdkd#5487: the instance group states EMR is still moving a group through. */
const MOVING_GROUP_STATES: ReadonlySet<string> = new Set([
  'PROVISIONING',
  'BOOTSTRAPPING',
  'RESIZING',
  'RECONFIGURING',
]);

/**
 * SDK Provider for `AWS::EMR::InstanceGroupConfig` (issue #1070).
 *
 * This type adds a standalone instance group (MASTER / CORE / TASK) to an
 * EXISTING EMR cluster (referenced by `JobFlowId`), rather than declaring the
 * group inline in `AWS::EMR::Cluster.Instances`. It was
 * `ProvisioningType: NON_PROVISIONABLE` when this provider landed; AWS has
 * since given it Cloud Control handlers, so a property this provider does not
 * handle routes the resource through Cloud Control.
 *
 * Lifecycle:
 *  - `create` → `AddInstanceGroups` (one group per call) + poll
 *    `ListInstanceGroups` until the new group is `RUNNING`. A failed terminal
 *    (`ARRESTED` / `TERMINATED` / `ENDED`) during the wait is a hard error.
 *  - `update` → only the two AWS-mutable properties: `InstanceCount`
 *    (`ModifyInstanceGroups`, resize; polled until settled) and
 *    `AutoScalingPolicy` (`PutAutoScalingPolicy` / `RemoveAutoScalingPolicy`).
 *    Every other property is registry-createOnly → routed through
 *    DELETE+CREATE by the replacement-detection layer; a createOnly change
 *    that reaches `update()` anyway is refused with a `--replace` pointer.
 *  - `delete` → **no standalone AWS API exists.** EMR cannot remove an
 *    instance group from a running cluster; a group's only lifecycle end is
 *    cluster termination. In the normal `cdkd destroy` the parent
 *    `AWS::EMR::Cluster` is terminated in the same run (its `TerminateJobFlows`
 *    releases every group + its EC2 instances), so this delete is a no-op that
 *    just drops cdkd state — leaving ZERO orphans. As a best effort for the
 *    less common "delete only the group, keep the cluster" case, a TASK group
 *    is scaled to 0 instances (`ModifyInstanceGroups InstanceCount: 0`) to
 *    release its instances; MASTER/CORE groups cannot be scaled to 0 and are a
 *    pure no-op. Never blocks the destroy (warn-and-continue).
 *
 * No `isSameResource` (go-to-k/cdkd#4606), deliberately: no EMR call reads a
 * group by its `ig-…` id alone (`ListInstanceGroups` needs the cluster id, which
 * that check is not given), and with no delete API a `'different'` would let a
 * successful deploy drop a journaled group that stays in its cluster. A
 * fix-forward's earlier group keeps the warning and exit 2.
 *
 * `getMinResourceTimeoutMs()` lifts the deploy engine's per-resource deadline
 * to the polling ceiling (mirrors `EMRClusterProvider`) so a slow add/resize
 * does not require `--resource-timeout`.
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
   * The failure wrap the create and update catches build.
   *
   * An AWS-authored failure reaches `build` as its CLASS plus the `--verbose`
   * pointer (go-to-k/cdkd#2319): a thrown message is persisted to
   * `deployments/{runId}.jsonl`, and an `AccessDeniedException` names the
   * caller's assumed-role ARN. AWS's own text goes to `debug` through the
   * operation's `maskSecrets` (`mask`), and the wrap is stamped
   * `markRedactedCause`, so the retry classifiers read the withheld text on the
   * `cause` chain. An "already exists" is restated
   * ({@link relayedNameCollision}). A cdkd-authored or transport error, or a
   * non-`Error` throw, keeps its text; the deploy engine masks a thrown
   * message.
   *
   * `build` must thread `error` as `cause`, and runs twice, so it must stay a
   * side-effect-free constructor call.
   */
  /**
   * The error a FAILED / terminal state read off a successful Describe throws
   * (go-to-k/cdkd#2319). AWS's reason (`Status.StateChangeReason`) reaches the
   * same persisted sink as a caught failure, and a validation reason names IAM
   * role ARNs, so the message carries the reason's code (if any) plus the
   * `--verbose` pointer ({@link describeAwsStatusReason}). The reason goes to
   * `debug` through the operation's masker, and becomes the `cause` the wrap
   * is stamped `markRedactedCause` over, so the retry classifiers still read it
   * as they read the message before. No reason keeps cdkd's fallback text.
   * `build` runs twice, so it must stay a side-effect-free constructor call
   * threading `cause`.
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

  /**
   * The cleanup-failure text a best-effort `warn` quotes after `head`
   * (go-to-k/cdkd#2319). An AWS-authored failure is named by its CLASS at
   * warn, since a denied call names the caller's assumed-role ARN; AWS's own
   * text goes to `debug` under the same `head`, masked. A cdkd-authored or
   * transport error keeps its text, masked.
   */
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

  /**
   * The client `AddInstanceGroups` goes through: SDK retries on, except a 5xx
   * (`withoutServerErrorRetries`, issue #2080). Separate so every other call
   * keeps the full SDK retry.
   */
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
    // Poll ceiling PLUS one interval so the internal wait times out before the
    // deploy engine's non-cancelling external deadline (see EMRClusterProvider).
    return this.maxWaitMs + this.pollIntervalMs;
  }

  // ─── CREATE ────────────────────────────────────────────────────────

  /** `create()`'s pre-flight, run before a destroy-then-create replacement's delete (go-to-k/cdkd#7627). */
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
      // Issue #2080: after an earlier ambiguous attempt, name the instance group
      // it may have added before a second AddInstanceGroups is sent. Detection
      // only -- see `orphan-report.ts`. Only a TASK instance group can
      // be duplicated: a cluster holds at most one MASTER and one CORE, so a
      // replay of either cannot add a second one.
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
          // No call reads one instance group by id: list the cluster's.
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
      // Before the lookup below, so a throw in it still marks the group created.
      createdGroupId = groupId;
      reportCreatedResource(logicalId, resourceType, groupId ?? ''); // go-to-k/cdkd#5511
      // Issue #4687: the SDK replayed this AddInstanceGroups inside its `send`, so
      // an earlier attempt may have made one too. Detection only.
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
      // go-to-k/cdkd#7132: a policy added with the group answers PENDING.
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
      // go-to-k/cdkd#4945: a TASK group a later step (the readiness wait)
      // failed after is scaled to 0, what delete() does (EMR has no delete
      // API), so a transient failure stays retryable and the empty group bills
      // nothing. MASTER / CORE cannot be scaled to 0; a replay of either
      // collides with the one this attempt added.
      let leftBehindGroupId = createdGroupId;
      if (leftBehindGroupId && properties['InstanceRole'] === 'TASK') {
        // Masked like the orphan report: the cluster id is a template value.
        const log = createMaskedLogSinks(this.logger, context?.maskSecrets);
        try {
          // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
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
      // go-to-k/cdkd#4583: the group exists once AddInstanceGroups returned its
      // id (the id delete() takes); name it for --revert-failed.
      if (leftBehindGroupId) {
        markCreatedBeforeFailure(thrown, logicalId, resourceType, leftBehindGroupId);
        // go-to-k/cdkd#4945: terminal. AddInstanceGroups sends no token, so the
        // engine's retry would add another TASK group (or collide on a MASTER /
        // CORE one) while the journal names one.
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
      // go-to-k/cdkd#7912: drops each rule's Action.Market, which EMR refuses here.
      AutoScalingPolicy: toSdkInstanceGroupAutoScalingPolicy(properties['AutoScalingPolicy']),
      CustomAmiId: properties['CustomAmiId'] as string | undefined,
    };
  }

  // ─── UPDATE ────────────────────────────────────────────────────────

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    const changed = (key: string): boolean => !jsonEqual(properties[key], previousProperties[key]);

    // Only InstanceCount + AutoScalingPolicy are mutable on AWS. Every other
    // property is registry-createOnly (routed through DELETE+CREATE before
    // reaching here); a createOnly change that arrives anyway means the
    // replacement layer was bypassed — refuse it with a --replace pointer.
    // A secret-derived `Name` is recorded as its `{{resolve:...}}` reference
    // and handed here resolved, which is no change (go-to-k/cdkd#4275).
    const MUTABLE = new Set(['InstanceCount', 'AutoScalingPolicy']);
    for (const key of Object.keys({ ...properties, ...previousProperties })) {
      if (!changed(key)) continue;
      if (
        !MUTABLE.has(key) &&
        // `JobFlowId` ADDRESSES the calls below by its desired value, so a secret
        // rotated under an unchanged reference would reach another cluster:
        // never exempted.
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
    // go-to-k/cdkd#7912: compared as sent, so a change to a rule's
    // Action.Market alone (never sent, never stored) re-sends no identical Put.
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
                // `?? 0` keeps the SENT count and the WAITED-FOR count (which
                // already defaults to 0) in agreement. Without it a template
                // that drops `InstanceCount` sends no member at all while the
                // wait polls for `RunningInstanceCount === 0`, burning the full
                // hour before a misleading timeout. Latent today — CFn marks
                // `InstanceCount` required — but the sibling fleet provider hit
                // the same send/wait mismatch for real (issue #1400).
                InstanceCount: toNumber(properties['InstanceCount']) ?? 0,
              },
            ],
          })
        );
        // The resize is async; poll until the group has actually reached the
        // new target instance count so the update does not report success
        // while instances are still being added/removed. Waiting on group
        // State alone is NOT enough: right after ModifyInstanceGroups the group
        // is still in the PRE-resize RUNNING state (it has not transitioned to
        // RESIZING yet), so a State-only wait returns instantly without waiting
        // for the resize. Wait on RunningInstanceCount === target instead.
        // Needs the cluster id — skip the wait if absent (a hand-written
        // template without JobFlowId); the modify still applied.
        if (jobFlowId) {
          await this.waitForGroupReady(
            jobFlowId,
            physicalId,
            logicalId,
            resourceType,
            toNumber(properties['InstanceCount']) ?? 0,
            // Resize path: tolerate a stale pre-modify failed state so a
            // deploy that RECOVERS a SUSPENDED group is not aborted by the
            // read lag. See waitForGroupReady's docstring.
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
        // go-to-k/cdkd#7912: the same conversion create() sends, so a rule's
        // Action.Market (no member of an instance group's policy) is dropped.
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
          // go-to-k/cdkd#7132: the Put answers PENDING; CloudFormation
          // completes only once the policy reads ATTACHED.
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
          // DETACHING -> DETACHED is not waited on (unmeasured, #7132).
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

  // ─── DELETE ────────────────────────────────────────────────────────

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    // There is NO standalone "delete instance group" API in EMR. An instance
    // group's only lifecycle end is cluster termination — the parent
    // AWS::EMR::Cluster's delete (TerminateJobFlows) releases every group and
    // its EC2 instances. In the normal destroy this delete therefore just
    // drops cdkd state and leaves zero orphans.
    //
    // Best effort for the "delete only the group, keep the cluster" case: a
    // TASK group is scaled to 0 to release its instances (MASTER/CORE cannot
    // be scaled to 0). Warn-and-continue — never block the destroy.
    const role = properties?.['InstanceRole'] as string | undefined;
    const jobFlowId = properties?.['JobFlowId'] as string | undefined;

    // go-to-k/cdkd#3952: see the instance-fleet provider -- a redacted
    // JobFlowId names no cluster, so the best-effort scale-to-0 is skipped.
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
          // A cluster or group already gone: the scale-in below meets the same
          // InvalidRequestException and owns the region check, so stay quiet here.
          if (error instanceof InvalidRequestException) {
            this.logger.debug(
              safeMsg`EMR instance group ${physicalId} policy removal skipped (cluster/group gone)`
            );
          } else {
            // Best effort like the scale-in below: the cluster's termination ends it too.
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
          // The cluster / group id is not valid in this region — either the
          // cluster is already terminating/gone, or the client points at the
          // wrong region. Guard with the state region before treating it as
          // already-cleaned-up.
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

  // ─── Attributes ────────────────────────────────────────────────────

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    // The only readOnly / GetAtt-served attribute is the instance group id,
    // which equals the physical id. `Ref` resolves to the same value. The CFn
    // schema renamed it `Id` -> `InstanceGroupId`; templates from an older
    // aws-cdk-lib still read `Id` (`attrId`), so both names are served.
    if (attributeName === 'Id' || attributeName === 'InstanceGroupId') return physicalId;
    return undefined;
  }

  // ─── Lifecycle polling ─────────────────────────────────────────────

  /**
   * Poll until the group is `RUNNING` AND its `RunningInstanceCount` equals
   * `expectedCount`. The count check is load-bearing on a resize: right after
   * `ModifyInstanceGroups` the group is still in the PRE-resize `RUNNING`
   * state (EMR has not flipped it to `RESIZING` yet), so a State-only wait
   * would return before the resize even starts. Waiting on the running count
   * reaching the requested target settles both create (0 -> N provisioning)
   * and resize (M -> N add/remove) correctly.
   * `toleratesStaleFailedState` MUST be true on the resize path and false on
   * create. It exists for the RECOVERY case: `SUSPENDED` (a resize that could
   * not complete) is precisely the state a user re-runs `cdkd deploy` to fix,
   * but the same pre-resize read lag documented above means the first poll
   * after `ModifyInstanceGroups` still reports `SUSPENDED`. Enforcing
   * {@link FAILED_STATES} on that stale read would abort the very resize that
   * recovers the group, on every attempt, making the state permanently
   * unrecoverable through cdkd.
   * So on a resize the failed-state check is suppressed until the group is
   * observed LEAVING whatever state it started in; from then on it is enforced
   * normally (a resize that transitions RUNNING -> RESIZING -> SUSPENDED still
   * fails fast, which is the case #1092 item 2 is about). A group that never
   * leaves its initial state falls through to the `maxWaitMs` timeout — the
   * pre-fix behavior, and strictly better than an unrecoverable resource.
   * Note the asymmetry that makes this specific to failed states: a stale
   * pre-resize `RUNNING` is harmless because the instance-count mismatch keeps
   * the loop polling. A stale `SUSPENDED` is terminal.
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
    const transientState = { count: 0 };
    let initialState: InstanceGroupState | undefined;
    let hasLeftInitialState = false;
    const capMs = sdkWaitCapMs('AWS::EMR::InstanceGroupConfig', this.maxWaitMs); // #8731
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
      `Timed out waiting for EMR instance group ${groupId} to reach RUNNING with ${expectedCount} instance(s) (${Math.round(capMs / 60000)} min)`,
      resourceType,
      logicalId,
      groupId
    );
  }

  /** go-to-k/cdkd#7912: `emr-instance-group-config/read-state.ts`. */
  canonicalizeDriftProperties = canonicalizeGroupDriftProperties;
  getDriftReadbackKeys = getGroupReadbackKeys;

  /** Drift read-back (go-to-k/cdkd#6769): `emr-instance-group-config/read-state.ts`. */
  readCurrentState(
    physicalId: string,
    _logicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readGroupState.call(this, physicalId, resourceType, properties);
  }

  /**
   * go-to-k/cdkd#5487: the group's mutable properties as AWS holds them, for
   * the engine's convergence step. `InstanceCount` is the RUNNING count — what
   * the group effectively has, whether it settled, is moving (which
   * `unsettledInTransition` refuses first) or is stuck in a failed state. `AutoScalingPolicy` is the attached policy's
   * description: its presence is what a comparison with the template needs,
   * and a re-sent Put is idempotent. A failed read throws.
   */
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
   * go-to-k/cdkd#5487: an unsettled `InstanceCount` is in transition while the
   * group is PROVISIONING, BOOTSTRAPPING, RESIZING or RECONFIGURING. A group at
   * rest in a failed or stuck state (SUSPENDED, ARRESTED) is not: the update
   * runs, compares the RUNNING count with the template and re-sends the resize
   * (the path that recovers such a group). The autoscaling policy is applied at
   * once. No cluster id: nothing to read here, and `readUnsettled` refuses with
   * the cause. A failed read keeps the name in transition.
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
      // go-to-k/cdkd#7269: a throttle is thrown, for the caller to ask again.
      rethrowIfThrottled(error);
      return new Set(['InstanceCount']);
    }
  }

  /** `emr-instance-group-config/scaling-policy-wait.ts`. */
  waitForAutoScalingPolicySettled(
    ...args: Parameters<typeof waitForAutoScalingPolicySettled>
  ): ReturnType<typeof waitForAutoScalingPolicySettled> {
    return waitForAutoScalingPolicySettled.call(this, ...args);
  }

  /** `emr-instance-group-config/find-group.ts`. */
  findGroupForPoll(
    clusterId: string,
    groupId: string,
    transientState: { count: number },
    maxConsecutiveTransient?: number
  ): Promise<InstanceGroup | undefined> {
    return findGroupForPoll.call(this, clusterId, groupId, transientState, maxConsecutiveTransient);
  }
}
