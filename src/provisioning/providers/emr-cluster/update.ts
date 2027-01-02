import type { EMRClusterProvider } from '../emr-cluster-provider.js';
import {
  DescribeClusterCommand,
  SetTerminationProtectionCommand,
  SetVisibleToAllUsersCommand,
  ModifyClusterCommand,
  AddTagsCommand,
  RemoveTagsCommand,
  PutManagedScalingPolicyCommand,
  RemoveManagedScalingPolicyCommand,
  PutAutoTerminationPolicyCommand,
  RemoveAutoTerminationPolicyCommand,
  SetUnhealthyNodeReplacementCommand,
  SetKeepJobFlowAliveWhenNoStepsCommand,
  type Cluster,
  type Tag,
} from '@aws-sdk/client-emr';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { protectedReplacementAdvice } from '../../replacement-protection-advice.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import { planTagDiff, tagPlanWarning, refuseMalformedDesiredTags } from '../../tag-list.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import { emrClusterInstancesReplaced } from '../../../analyzer/replacement-rules.js';
import { EMRInstanceGroupConfigProvider } from '../emr-instance-group-config-provider.js';
import { EMRInstanceFleetConfigProvider } from '../emr-instance-fleet-config-provider.js';
import { isSecretDerivedValue, type MaskerFn } from '../../masked-retry-logger.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { managedScalingPolicyUnbuildable, nonObjectPolicyBlock } from './create.js';
import { markRefusedBeforeApplying } from '../../../deployment/prior-attempt-scope.js';
import {
  MUTABLE_TOP_LEVEL_PROPS,
  LEFT_IN_PLACE_ON_REMOVAL,
  leftInPlaceWarning,
  observedKeepAlive,
  autoTerminateNotRestoredWarning,
  keepAliveUnconfirmedWarning,
  keptVisibleToAllUsersWarning,
  toNumber,
  toBoolean,
  isPlainObject,
  jsonEqual,
  withRecordedReferences,
  type InstancesResize,
  type InstancesInPlacePlan,
  type InstancesTargets,
  NO_INSTANCES_TARGETS,
  ENDED_GROUP_STATES,
  ENDED_FLEET_STATES,
  IDENTITY_MASK,
  EMPTY_INSTANCES_PLAN,
  FLEET_IN_PLACE_MEMBERS,
  planInstancesInPlace,
  removesCapacity,
  ENDING_STATES,
} from './shared.js';
import {
  sdkWaitCapMs,
  sdkWaitDeadline,
  type SdkWaitDeadline,
} from '../../resource-timeout-registry.js';

/**
 * Resolve every target before any mutating call. Refuse secret-derived names: rotation could
 * address another group.
 */
export async function resolveInstancesTargets(
  this: EMRClusterProvider,
  logicalId: string,
  clusterId: string,
  plan: InstancesInPlacePlan
): Promise<InstancesTargets> {
  const refuse = (resize: InstancesResize, why: string): never => {
    throw new ProvisioningError(
      safeMsg`Cannot apply Instances.${resize.path} to EMR cluster ${clusterId}: ` + why,
      'AWS::EMR::Cluster',
      logicalId,
      clusterId
    );
  };
  const pick = <T extends { Id?: string | undefined; Name?: string | undefined }>(
    candidates: T[],
    resize: InstancesResize,
    kind: string,
    shapeOf: (candidate: T) => Record<string, string | undefined> | undefined
  ): string => {
    const name = resize.next['Name'];
    const matchKey = typeof name === 'string' ? 'Name' : 'InstanceType';
    if (resize.type === 'TASK' && isSecretDerivedValue(resize.prev[matchKey], IDENTITY_MASK)) {
      refuse(
        resize,
        `its ${matchKey} is a secret reference, which cannot address an instance ${kind}; declare it literally`
      );
    }
    let matches = candidates;
    let byShape = false;
    if (resize.type === 'TASK') {
      if (typeof name === 'string') {
        matches = candidates.filter((c) => c.Name === name);
      } else {
        const want: Record<string, unknown> = {
          InstanceType: resize.next['InstanceType'],
          Market: resize.next['Market'] ?? 'ON_DEMAND',
          ...(resize.next['BidPrice'] !== undefined && { BidPrice: resize.next['BidPrice'] }),
        };
        matches = candidates.filter((c) => {
          const shape = shapeOf(c);
          return (
            shape === undefined ||
            Object.entries(want).every(([key, value]) =>
              key === 'BidPrice'
                ? Number.parseFloat(String(shape[key])) === Number.parseFloat(String(value))
                : shape[key] === value
            )
          );
        });
        byShape = true;
      }
    }
    if (matches.length !== 1 || matches[0]!.Id === undefined) {
      refuse(
        resize,
        `found ${String(matches.length)} matching ${resize.type} instance ${kind}s, expected exactly one` +
          (byShape && matches.length > 1
            ? ' (cdkd cannot tell them apart; giving the entry a Name now would replace the cluster)'
            : '')
      );
    }
    return matches[0]!.Id!;
  };
  const groups =
    plan.groups.length > 0
      ? (await this.listInstanceGroups(clusterId)).filter(
          (g) => !ENDED_GROUP_STATES.has(g.Status?.State ?? '')
        )
      : [];
  const fleets =
    plan.fleets.length > 0
      ? (await this.listInstanceFleets(clusterId)).filter(
          (f) => !ENDED_FLEET_STATES.has(f.Status?.State ?? '')
        )
      : [];
  return {
    groups: plan.groups.map((resize) => ({
      resize,
      id: pick(
        groups.filter((g) => g.InstanceGroupType === resize.type),
        resize,
        'group',
        (g) => ({ InstanceType: g.InstanceType, Market: g.Market, BidPrice: g.BidPrice })
      ),
    })),
    fleets: plan.fleets.map((resize) => ({
      resize,
      id: pick(
        fleets.filter((f) => f.InstanceFleetType === resize.type),
        resize,
        'fleet',
        () => undefined
      ),
    })),
  };
}

/** EMR refuses concurrent resizes: resize one at a time under one shared wait budget. */
export async function applyInstancesResizes(
  this: EMRClusterProvider,
  logicalId: string,
  clusterId: string,
  targets: InstancesTargets,
  deadline: SdkWaitDeadline,
  mask: MaskerFn | undefined
): Promise<void> {
  if (targets.groups.length === 0 && targets.fleets.length === 0) return;
  const options = (resize: InstancesResize): { pollIntervalMs: number; maxWaitMs: number } => {
    const remaining = deadline.expiresAt - Date.now();
    if (remaining <= 0) {
      throw new ProvisioningError(
        safeMsg`Timed out before applying Instances.${resize.path} to EMR cluster ${clusterId}: the earlier resizes used the whole wait (${String(Math.round(deadline.capMs / 60000))} min)`,
        'AWS::EMR::Cluster',
        logicalId,
        clusterId
      );
    }
    return { pollIntervalMs: this.pollIntervalMs, maxWaitMs: remaining };
  };
  const context = mask ? { maskSecrets: mask } : undefined;
  const restated = async (resize: InstancesResize, run: () => Promise<unknown>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      if (!(error instanceof ProvisioningError)) throw error;
      throw new ProvisioningError(
        safeMsg`Failed to apply Instances.${resize.path} to EMR cluster ${clusterId}: ` +
          error.message,
        'AWS::EMR::Cluster',
        logicalId,
        clusterId,
        error
      );
    }
  };
  for (const { resize, id } of targets.groups) {
    const bag = (side: Record<string, unknown>): Record<string, unknown> => ({
      JobFlowId: clusterId,
      InstanceCount: side['InstanceCount'],
      AutoScalingPolicy: side['AutoScalingPolicy'],
    });
    const delegateOptions = options(resize);
    await restated(resize, () =>
      new EMRInstanceGroupConfigProvider(delegateOptions).update(
        logicalId,
        id,
        'AWS::EMR::InstanceGroupConfig',
        bag(resize.next),
        bag(resize.prev),
        context
      )
    );
  }
  for (const { resize, id } of targets.fleets) {
    const bag = (side: Record<string, unknown>): Record<string, unknown> => ({
      ClusterId: clusterId,
      InstanceFleetType: resize.type,
      TargetOnDemandCapacity: side['TargetOnDemandCapacity'],
      TargetSpotCapacity: side['TargetSpotCapacity'],
    });
    const delegateOptions = options(resize);
    await restated(resize, () =>
      new EMRInstanceFleetConfigProvider(delegateOptions).update(
        logicalId,
        id,
        'AWS::EMR::InstanceFleetConfig',
        bag(resize.next),
        bag(resize.prev),
        context
      )
    );
  }
}

export async function update(
  this: EMRClusterProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const resizeDeadline = sdkWaitDeadline(sdkWaitCapMs('AWS::EMR::Cluster', this.maxWaitMs));

  const changed = (key: string): boolean => !jsonEqual(properties[key], previousProperties[key]);

  const nextInstances = (properties['Instances'] ?? {}) as Record<string, unknown>;
  const prevInstances = (previousProperties['Instances'] ?? {}) as Record<string, unknown>;

  // Replacement also needs `--force-stateful-recreation`, and neither flag clears
  // `TerminationProtected`.
  const replaceRemedy = (): string => {
    const replaceFlags = deployReplaceCommand(true);
    // Use `toBoolean`, the wire's predicate: a `TerminationProtected` of `1` is sent as protected.
    return toBoolean(prevInstances['TerminationProtected']) === true
      ? protectedReplacementAdvice({
          evidence:
            "cdkd's recorded properties for this cluster carry " +
            'Instances.TerminationProtected: true',
          replaceFlags,
          disable: {
            before: 'aws emr modify-cluster-attributes --cluster-id',
            identifier: physicalId,
            after: '--no-termination-protected',
          },
        })
      : `Re-deploy with ${replaceFlags}, or destroy + redeploy the stack.`;
  };

  let instancesPlan: InstancesInPlacePlan = EMPTY_INSTANCES_PLAN;
  if (changed('Instances')) {
    // Judge a resolved secret as its recorded reference, as the deploy diff does; plan in-place
    // edits from raw sides.
    const mask = context?.maskSecrets;
    const isReplacingMember = (key: string): boolean =>
      emrClusterInstancesReplaced(
        { [key]: prevInstances[key] },
        { [key]: withRecordedReferences(nextInstances[key], prevInstances[key], mask) }
      );
    const movedKeys = [
      ...new Set([...Object.keys(nextInstances), ...Object.keys(prevInstances)]),
    ].filter((key) => !jsonEqual(nextInstances[key], prevInstances[key]));
    const blockIsObject = (value: unknown): boolean =>
      value == null || (typeof value === 'object' && !Array.isArray(value));
    const blocksAreObjects =
      blockIsObject(properties['Instances']) && blockIsObject(previousProperties['Instances']);
    const replacing = blocksAreObjects
      ? movedKeys.some(isReplacingMember)
      : emrClusterInstancesReplaced(previousProperties['Instances'], properties['Instances']);
    if (replacing) {
      const named = blocksAreObjects ? movedKeys.find(isReplacingMember) : undefined;
      const subject =
        named === undefined
          ? safeMsg`AWS EMR Cluster's Instances block`
          : safeMsg`AWS EMR Cluster Instances.${named}`;
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `${subject} cannot be updated in place — CloudFormation replaces the cluster for this change. ` +
          replaceRemedy()
      );
    }
    instancesPlan = planInstancesInPlace(prevInstances, nextInstances);
  }
  const terminationProtectedChanged = instancesPlan.terminationProtected;

  for (const key of Object.keys({ ...properties, ...previousProperties })) {
    if (key === 'Instances') continue;
    if (!changed(key)) continue;
    if (
      !MUTABLE_TOP_LEVEL_PROPS.has(key) &&
      !(await unchangedBehindSecretReference({
        resourceType,
        key,
        desired: properties[key],
        previous: previousProperties[key],
        maskSecrets: context?.maskSecrets,
      }))
    ) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        safeMsg`AWS EMR Cluster ${key} is immutable on AWS — it is fixed at cluster creation. ` +
          replaceRemedy()
      );
    }
  }

  // A removed `UnhealthyNodeReplacement` resets to EMR's default, true; send it even if the record
  // says true (live may differ).
  let unhealthyToSend = toBoolean(nextInstances['UnhealthyNodeReplacement']);
  if (
    instancesPlan.unhealthyNodeReplacement &&
    nextInstances['UnhealthyNodeReplacement'] === undefined
  ) {
    const observedInstances = context?.replayingState
      ? context.restoredObservedProperties?.['Instances']
      : undefined;
    const observed = isPlainObject(observedInstances)
      ? observedInstances['UnhealthyNodeReplacement']
      : undefined;
    unhealthyToSend = typeof observed === 'boolean' ? observed : true;
  }

  // Refuse only on a template deploy: in a replay or drift revert the block means no policy, so
  // Remove is right.
  // cfn-verdict: emr-managed-scaling-unbuildable (dated in scripts/cfn-verdicts.ts, #8006)
  // cfn-verdict: emr-policy-block-not-object-update (dated in scripts/cfn-verdicts.ts, #8006)
  if (!context?.replayingState && !context?.desiredFromAwsReadback) {
    const nonObject = nonObjectPolicyBlock(properties);
    if (nonObject !== undefined && changed(nonObject)) {
      throw markRefusedBeforeApplying(
        markNonRetryable(
          new ProvisioningError(
            safeMsg`Failed to update EMR Cluster ${logicalId}: ${nonObject} is not an object, and CloudFormation refuses it too. Nothing was changed.`,
            resourceType,
            logicalId,
            physicalId
          )
        )
      );
    }
    const previousPolicy = previousProperties['ManagedScalingPolicy'];
    if (
      changed('ManagedScalingPolicy') &&
      managedScalingPolicyUnbuildable(properties) &&
      previousPolicy != null &&
      !managedScalingPolicyUnbuildable(previousProperties)
    ) {
      // Never suggest `--replace` for this template error: the new cluster would have no policy.
      // cfn-verdict: emr-managed-scaling-no-compute-limits (dated in scripts/cfn-verdicts.ts, #8006)
      throw markRefusedBeforeApplying(
        markNonRetryable(
          new ProvisioningError(
            safeMsg`Failed to update EMR Cluster ${logicalId}: ManagedScalingPolicy declares no ComputeLimits, so there is no policy to put; CloudFormation fails this update too ("The input provided is null or empty"). Declare ComputeLimits, or remove the whole ManagedScalingPolicy to remove the policy. Nothing was changed.`,
            resourceType,
            logicalId,
            physicalId
          )
        )
      );
    }
  }
  const managedScalingChanged = changed('ManagedScalingPolicy');

  // A non-numeric or removed capacity would be sent as 0 and scale the group or fleet away.
  // cfn-verdict: emr-fleet-capacity-removal (dated in scripts/cfn-verdicts.ts, #8006)
  const unusable = (
    resize: InstancesResize,
    keys: readonly string[],
    refuseRemoval: boolean
  ): string | undefined => {
    for (const key of keys) {
      if (resize.next[key] !== undefined && toNumber(resize.next[key]) === undefined) {
        return safeMsg`Instances.${resize.path}.${key} is not a number, so cdkd cannot resize to it.`;
      }
      if (refuseRemoval && removesCapacity(resize, key)) {
        return key === 'InstanceCount'
          ? safeMsg`removing Instances.${resize.path}.${key} is refused: CloudFormation requires it, and sending none would scale the group to 0. Declare it explicitly instead.`
          : safeMsg`removing Instances.${resize.path}.${key} fails under CloudFormation too (ModifyInstanceFleet needs both capacities). Declare it explicitly instead (0 for none).`;
      }
    }
    return undefined;
  };
  const keepNumeric = (
    resizes: readonly InstancesResize[],
    keys: readonly string[],
    refuseRemoval = false
  ): InstancesResize[] =>
    resizes.filter((resize) => {
      const why = unusable(resize, keys, refuseRemoval);
      if (why === undefined) return true;
      const message = safeMsg`${logicalId} (AWS::EMR::Cluster): ` + why;
      if (!context?.replayingState) {
        throw new ResourceUpdateNotSupportedError(resourceType, logicalId, message);
      }
      this.logger.warn(
        keys.includes('InstanceCount') &&
          !jsonEqual(resize.prev['AutoScalingPolicy'], resize.next['AutoScalingPolicy'])
          ? safeMsg`${message} The rollback leaves the live size in place, and the group's AutoScalingPolicy change is not applied either.`
          : safeMsg`${message} The rollback leaves the live size in place.`
      );
      return false;
    });
  instancesPlan = {
    ...instancesPlan,
    groups: keepNumeric(instancesPlan.groups, ['InstanceCount'], true),
    fleets: keepNumeric(instancesPlan.fleets, FLEET_IN_PLACE_MEMBERS, true),
  };

  // An in-place revert does not send `false` back: it ends an idle cluster at once, and the recorded
  // reading can be stale.
  const keepAliveBefore = observedKeepAlive(context);
  const autoTerminateNotRestored =
    context?.replayingState === true &&
    nextInstances['KeepJobFlowAliveWhenNoSteps'] == null &&
    toBoolean(prevInstances['KeepJobFlowAliveWhenNoSteps']) === true &&
    keepAliveBefore !== true;

  let sendKeepAlive = instancesPlan.keepAliveDeclared;
  if (instancesPlan.keepAliveDeclared) {
    let cluster: Cluster | undefined;
    try {
      cluster = await this.describeClusterOrUndefined(physicalId);
    } catch (error) {
      if (!context?.replayingState) {
        const cause = error instanceof Error ? error : undefined;
        throw this.wrapCaughtError(
          context?.maskSecrets,
          error,
          (text) =>
            new ProvisioningError(
              `Failed to update EMR Cluster ${logicalId}: ${text}`,
              resourceType,
              logicalId,
              physicalId,
              cause
            )
        );
      }
      this.logger.debug(
        safeMsg`DescribeCluster before the keep-alive call for ${physicalId} failed (sending the call): ${describeAwsFailure(error).detail}`
      );
    }
    // Most clusters already stay alive: no call then, so no new permission is needed.
    if (cluster?.AutoTerminate === false) sendKeepAlive = false;
    // EMR accepts the call on an ended cluster and changes nothing, so the deploy would report
    // success with no cluster running.
    const state = cluster?.Status?.State;
    if (!context?.replayingState && state !== undefined && ENDING_STATES.has(state)) {
      throw new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        safeMsg`EMR cluster ${physicalId} has already ended, so Instances.KeepJobFlowAliveWhenNoSteps: true cannot keep it running. ` +
          // Termination protection cannot block here: the delete skips an ended cluster.
          `Re-deploy with ${deployReplaceCommand(true)}, or destroy + redeploy the stack.`
      );
    }
  }

  let instancesTargets = NO_INSTANCES_TARGETS;
  if (instancesPlan.groups.length > 0 || instancesPlan.fleets.length > 0) {
    try {
      instancesTargets = await this.resolveInstancesTargets(logicalId, physicalId, instancesPlan);
    } catch (error) {
      if (error instanceof ProvisioningError) throw error;
      const cause = error instanceof Error ? error : undefined;
      throw this.wrapCaughtError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to update EMR Cluster ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      );
    }
  }

  // Warn only after the update succeeds, or a retried attempt repeats it.
  const removed = context?.removedProperties;
  const leftInPlaceNames = LEFT_IN_PLACE_ON_REMOVAL.filter((key) =>
    removed !== undefined
      ? removed.has(key)
      : properties[key] === undefined && previousProperties[key] !== undefined
  );
  const warnLeftInPlace = (): void => {
    if (leftInPlaceNames.length === 0 || context?.desiredFromAwsReadback) return;
    this.logger.warn(
      leftInPlaceWarning(
        logicalId,
        leftInPlaceNames,
        context?.replayingState ? 'rollback' : 'deploy'
      )
    );
  };

  let visibleToSend = toBoolean(properties['VisibleToAllUsers']);
  let visibleKept: 'deploy' | 'rollback' | undefined;
  if (visibleToSend === undefined && previousProperties['VisibleToAllUsers'] !== undefined) {
    if (context?.replayingState) {
      const observed = context.restoredObservedProperties?.['VisibleToAllUsers'];
      if (typeof observed === 'boolean') visibleToSend = observed;
      else visibleKept = 'rollback';
    } else if (
      !context?.desiredFromAwsReadback &&
      (removed === undefined || removed.has('VisibleToAllUsers'))
    ) {
      visibleKept = 'deploy';
    }
  }
  const warnKept = (): void => {
    if (visibleKept) this.logger.warn(keptVisibleToAllUsersWarning(logicalId, visibleKept));
    if (autoTerminateNotRestored)
      this.logger.warn(autoTerminateNotRestoredWarning(logicalId, keepAliveBefore === false));
  };
  const visibleChanged = visibleToSend !== undefined && changed('VisibleToAllUsers');
  const stepConcurrencyChanged =
    changed('StepConcurrencyLevel') && properties['StepConcurrencyLevel'] !== undefined;
  const autoTerminationChanged = changed('AutoTerminationPolicy');
  const tagsChanged = changed('Tags');

  if (
    !terminationProtectedChanged &&
    !instancesPlan.unhealthyNodeReplacement &&
    !sendKeepAlive &&
    instancesPlan.groups.length === 0 &&
    instancesPlan.fleets.length === 0 &&
    !visibleChanged &&
    !stepConcurrencyChanged &&
    !managedScalingChanged &&
    !autoTerminationChanged &&
    !tagsChanged
  ) {
    this.logger.debug(`No mutable diff for EMR Cluster ${logicalId}, skipping update`);
    warnLeftInPlace();
    warnKept();
    return { physicalId, wasReplaced: false };
  }

  this.logger.debug(`Updating EMR Cluster ${logicalId}: ${physicalId}`);

  try {
    if (terminationProtectedChanged) {
      // CloudFormation resets a removed `TerminationProtected` to false, in place.
      throwIfDeadlineExpired();
      await this.getClient().send(
        new SetTerminationProtectionCommand({
          JobFlowIds: [physicalId],
          TerminationProtected: toBoolean(nextInstances['TerminationProtected']) ?? false,
        })
      );
    }

    if (instancesPlan.unhealthyNodeReplacement) {
      throwIfDeadlineExpired();
      await this.getClient().send(
        new SetUnhealthyNodeReplacementCommand({
          JobFlowIds: [physicalId],
          UnhealthyNodeReplacement: unhealthyToSend,
        })
      );
    }

    if (sendKeepAlive) {
      // An older cdkd created a cluster without the member as auto-terminating.
      throwIfDeadlineExpired();
      await this.getClient().send(
        new SetKeepJobFlowAliveWhenNoStepsCommand({
          JobFlowIds: [physicalId],
          KeepJobFlowAliveWhenNoSteps: true,
        })
      );
    }

    await this.applyInstancesResizes(
      logicalId,
      physicalId,
      instancesTargets,
      resizeDeadline,
      context?.maskSecrets
    );

    if (visibleChanged) {
      throwIfDeadlineExpired();
      await this.getClient().send(
        new SetVisibleToAllUsersCommand({
          JobFlowIds: [physicalId],
          VisibleToAllUsers: visibleToSend,
        })
      );
    }

    if (stepConcurrencyChanged) {
      throwIfDeadlineExpired();
      await this.getClient().send(
        new ModifyClusterCommand({
          ClusterId: physicalId,
          StepConcurrencyLevel: toNumber(properties['StepConcurrencyLevel']),
        })
      );
    }

    if (managedScalingChanged) {
      const next = this.toManagedScalingPolicy(
        properties['ManagedScalingPolicy'] as Record<string, unknown> | undefined
      );
      if (next) {
        throwIfDeadlineExpired();
        await this.getClient().send(
          new PutManagedScalingPolicyCommand({
            ClusterId: physicalId,
            ManagedScalingPolicy: next,
          })
        );
      } else {
        throwIfDeadlineExpired();
        await this.getClient().send(
          new RemoveManagedScalingPolicyCommand({ ClusterId: physicalId })
        );
      }
    }

    if (autoTerminationChanged) {
      const next = this.toAutoTerminationPolicy(
        properties['AutoTerminationPolicy'] as Record<string, unknown> | undefined
      );
      if (next && next.IdleTimeout !== undefined) {
        throwIfDeadlineExpired();
        await this.getClient().send(
          new PutAutoTerminationPolicyCommand({
            ClusterId: physicalId,
            AutoTerminationPolicy: next,
          })
        );
      } else {
        throwIfDeadlineExpired();
        await this.getClient().send(
          new RemoveAutoTerminationPolicyCommand({ ClusterId: physicalId })
        );
      }
    }

    if (tagsChanged) {
      throwIfDeadlineExpired();
      await this.applyTagDiff(
        physicalId,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags']
      );
    }

    let cluster: Cluster | undefined;
    try {
      const resp = await this.getClient().send(
        new DescribeClusterCommand({ ClusterId: physicalId })
      );
      cluster = resp.Cluster;
    } catch (describeError) {
      this.logger.debug(
        `Post-update attribute refresh for ${physicalId} failed (returning without attributes): ${
          describeAwsFailure(describeError).detail
        }`
      );
    }

    if (sendKeepAlive && !context?.replayingState) {
      // The last step can finish between the check above and the setter.
      const state = cluster?.Status?.State;
      if (state === undefined) {
        this.logger.warn(keepAliveUnconfirmedWarning(logicalId));
      } else if (ENDING_STATES.has(state)) {
        throw new ProvisioningError(
          safeMsg`EMR cluster ${physicalId} ended during this update, before Instances.KeepJobFlowAliveWhenNoSteps: true took effect. ` +
            `Re-deploy with ${deployReplaceCommand(true)}, or destroy + redeploy the stack.`,
          resourceType,
          logicalId,
          physicalId
        );
      }
    }

    this.logger.debug(`Successfully updated EMR Cluster ${logicalId}`);
    warnLeftInPlace();
    warnKept();

    return {
      physicalId,
      wasReplaced: false,
      ...(cluster && { attributes: this.buildAttributes(cluster) }),
    };
  } catch (error) {
    if (error instanceof ProvisioningError) throw error;
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      context?.maskSecrets,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update EMR Cluster ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

export async function applyTagDiff(
  this: EMRClusterProvider,
  physicalId: string,
  resourceType: string,
  logicalId: string,
  prevTagsRaw: unknown,
  nextTagsRaw: unknown
): Promise<void> {
  const plan = planTagDiff(prevTagsRaw, nextTagsRaw);
  const tagWarning = tagPlanWarning(plan, resourceType, logicalId);
  if (tagWarning !== undefined) {
    this.logger.warn(tagWarning);
  }
  const toSet: Tag[] = [...plan.set].map(([Key, Value]) => ({ Key, Value }));
  const toRemove = plan.remove;

  if (toRemove.length > 0) {
    await this.getClient().send(
      new RemoveTagsCommand({ ResourceId: physicalId, TagKeys: toRemove })
    );
  }
  if (toSet.length > 0) {
    throwIfDeadlineExpired();
    await this.getClient().send(new AddTagsCommand({ ResourceId: physicalId, Tags: toSet }));
  }
}
