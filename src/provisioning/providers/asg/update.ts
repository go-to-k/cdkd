import type { ASGProvider } from '../asg-provider.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  elbv2TrafficSourceIds,
  trafficSourcesMovedIn,
  type TrafficSourceEntry,
} from './update-lists.js';
import {
  UpdateAutoScalingGroupCommand,
  type AvailabilityZoneDistribution,
  type AvailabilityZoneImpairmentPolicy,
  type CapacityReservationSpecification,
  type DeletionProtection,
  type InstanceLifecyclePolicy,
  type InstanceMaintenancePolicy,
} from '@aws-sdk/client-auto-scaling';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../../deployment/retryable-errors.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { ResourceUpdateResult, UpdateContext } from '../../../types/resource.js';
import { clearOnUpdateRemoval, withRemovalDefaults } from '../../update-removal.js';
import { protectedReplacementAdvice } from '../../replacement-protection-advice.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import { createMaskedLogSinks, withDerivedNameMasks } from '../../masked-retry-logger.js';
import { zoneMembers } from './shared.js';
import { ignoresUnmodifiedGroupSize } from './update-policy.js';
import { runInstanceRefresh, runningRefreshOf, selectInstanceRefresh } from './instance-refresh.js';
import { markRefusedBeforeApplying } from '../../../deployment/prior-attempt-scope.js';
import { launchTemplateRefusal, mixedInstancesPolicyFromReadback } from './core.js';
import { keptFields } from '../../kept-list-members.js';
import { withoutRefusedEmptyLists } from '../../refused-empty-lists.js';

export async function update(
  this: ASGProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  properties = withoutRefusedEmptyLists(resourceType, properties, 'update');
  const startedAt = Date.now();
  properties = withRemovalDefaults(
    this.removalDefaults,
    resourceType,
    properties,
    previousProperties,
    context
  );
  if (resourceType !== 'AWS::AutoScaling::AutoScalingGroup') {
    throw new ProvisioningError(
      `Unsupported resource type: ${resourceType}`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  // After secret rotation the physical id holds the old value, so mask using the recorded name
  // too.
  const { mask } = withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    [[previousProperties['AutoScalingGroupName'], physicalId]]
  );
  this.logger.debug(`Updating AutoScalingGroup ${logicalId}: ${mask(physicalId)}`);

  const stringEq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  if (
    !stringEq(properties['AutoScalingGroupName'], previousProperties['AutoScalingGroupName']) &&
    !(await unchangedBehindSecretReference({
      resourceType,
      key: 'AutoScalingGroupName',
      desired: properties['AutoScalingGroupName'],
      previous: previousProperties['AutoScalingGroupName'],
      physicalName: physicalId,
    }))
  ) {
    // Only 'prevent-all-deletion' blocks a replacement delete, which uses ForceDelete: false. Read
    // the recorded value: AWS still holds it.
    const recordedProtection = previousProperties['DeletionProtection'];
    const remedy =
      recordedProtection === 'prevent-all-deletion'
        ? protectedReplacementAdvice({
            evidence:
              "cdkd's recorded properties for this group carry " +
              'DeletionProtection: prevent-all-deletion',
            replaceFlags: deployReplaceCommand(),
            disable: {
              before: 'aws autoscaling update-auto-scaling-group --auto-scaling-group-name',
              identifier: physicalId,
              after: '--deletion-protection none',
              maskSecrets: mask,
            },
          })
        : `Use ${deployReplaceCommand()} to replace the group.`;
    throw new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      'AutoScalingGroupName is immutable on AWS — UpdateAutoScalingGroup does not accept a new name; the name is fixed at creation. ' +
        remedy
    );
  }
  const launchTemplateProblem = launchTemplateRefusal(properties);
  if (launchTemplateProblem !== undefined) {
    const text = `${launchTemplateProblem} on AutoScalingGroup ${logicalId}`;
    if (context?.replayingState !== true) {
      throw markRefusedBeforeApplying(
        markNonRetryable(
          new ProvisioningError(
            `Failed to update AutoScalingGroup ${logicalId}: ${text}. Nothing was changed.`,
            resourceType,
            logicalId,
            physicalId
          )
        )
      );
    }
    this.logger.warn(safeMsg`${text}; the replay sends no LaunchTemplate and the live one stays.`);
  }
  // Choose the refresh before any call so a conflicting policy pair is refused before the group
  // changes.
  const refresh = selectInstanceRefresh(
    context?.updatePolicy,
    properties,
    previousProperties,
    context?.unsettledProperties
  );
  if (refresh.kind === 'conflict') {
    const text = safeMsg`UpdatePolicy declares both AutoScalingInstanceRefresh and AutoScalingRollingUpdate on AutoScalingGroup ${logicalId}; CloudFormation fails such an update. Keep one of the two.`;
    if (context?.replayingState !== true) {
      throw markRefusedBeforeApplying(
        markNonRetryable(new ProvisioningError(text, resourceType, logicalId, physicalId))
      );
    }
    this.logger.warn(safeMsg`${text} No instance refresh is started.`);
  }
  // A refresh already running must be refused before any write, or ours fails only after the group
  // changed.
  if (
    (refresh.kind === 'rolling' || refresh.kind === 'instance-refresh') &&
    context?.replayingState !== true
  ) {
    const running = await runningRefreshOf(this, physicalId);
    if (running !== undefined) {
      throw markRefusedBeforeApplying(
        markNonRetryable(
          new ProvisioningError(
            mask(
              `Failed to update AutoScalingGroup ${logicalId}: instance refresh ${running} is already running on the group, and AWS runs one at a time. Wait for it to finish or cancel it, then deploy again. Nothing was changed.`
            ),
            resourceType,
            logicalId,
            physicalId
          )
        )
      );
    }
  }
  const { next, prev, retained } = await this.readUpdateLists(
    logicalId,
    physicalId,
    resourceType,
    {
      Tags: properties['Tags'],
      LoadBalancerNames: properties['LoadBalancerNames'],
      TargetGroupARNs: properties['TargetGroupARNs'],
      MetricsCollection: properties['MetricsCollection'],
      LifecycleHookSpecificationList: properties['LifecycleHookSpecificationList'],
      TrafficSources: properties['TrafficSources'],
      NotificationConfigurations: properties['NotificationConfigurations'],
    },
    {
      Tags: previousProperties['Tags'],
      LoadBalancerNames: previousProperties['LoadBalancerNames'],
      TargetGroupARNs: previousProperties['TargetGroupARNs'],
      MetricsCollection: previousProperties['MetricsCollection'],
      LifecycleHookSpecificationList: previousProperties['LifecycleHookSpecificationList'],
      TrafficSources: previousProperties['TrafficSources'],
      NotificationConfigurations: previousProperties['NotificationConfigurations'],
    }
  );
  let result: ResourceUpdateResult;
  try {
    await this.applyTagsDiff(physicalId, next.Tags, prev.Tags);
    // go-to-k/cdkd#8837: a member moving from either list to TrafficSources
    // is attached there in that list's swap, right after its detach, so no
    // stop between the steps leaves it attached to neither; the
    // TrafficSources step below then counts it as already attached.
    const nextLbs = next.LoadBalancerNames as string[];
    const nextTgs = next.TargetGroupARNs as string[];
    const lbsMovedIn = trafficSourcesMovedIn(
      (prev.LoadBalancerNames as string[]).filter((n) => !nextLbs.includes(n)),
      next.TrafficSources,
      prev.TrafficSources
    );
    const tgsMovedIn = trafficSourcesMovedIn(
      (prev.TargetGroupARNs as string[]).filter((a) => !nextTgs.includes(a)),
      next.TrafficSources,
      prev.TrafficSources
    );
    await this.applyLoadBalancerNamesDiff(
      physicalId,
      nextLbs,
      prev.LoadBalancerNames as string[],
      lbsMovedIn,
      mask
    );
    // AWS lists a target group attached as a traffic source under
    // TargetGroupARNs too. One the template keeps there stays listed, so the
    // poll expects it; one the TrafficSources step attaches or detaches after
    // the poll may already be either way (a retry after a partial update).
    const prevTsTgs = elbv2TrafficSourceIds(prev.TrafficSources);
    const nextTsTgs = elbv2TrafficSourceIds(next.TrafficSources);
    const keptTsTgs = prevTsTgs.filter((a) => nextTsTgs.includes(a));
    await this.applyTargetGroupArnsDiff(
      physicalId,
      nextTgs,
      prev.TargetGroupARNs as string[],
      mask,
      [...retained.TargetGroupARNs, ...keptTsTgs],
      tgsMovedIn,
      [...prevTsTgs, ...nextTsTgs].filter((a) => !keptTsTgs.includes(a))
    );
    await this.applyMetricsCollectionDiff(
      physicalId,
      next.MetricsCollection,
      prev.MetricsCollection
    );
    await this.applyLifecycleHooksDiff(
      physicalId,
      next.LifecycleHookSpecificationList,
      prev.LifecycleHookSpecificationList
    );
    await this.applyTrafficSourcesDiff(
      physicalId,
      next.TrafficSources,
      // A traffic source the template moves to LoadBalancerNames or
      // TargetGroupARNs is attached there now: detaching it here would take
      // off what the template declares.
      [
        ...(prev.TrafficSources as TrafficSourceEntry[]).filter(
          (e) =>
            e.Identifier === undefined ||
            (next.TrafficSources as TrafficSourceEntry[]).some(
              (n) => n.Identifier === e.Identifier
            ) ||
            !(nextLbs.includes(e.Identifier) || nextTgs.includes(e.Identifier))
        ),
        ...lbsMovedIn,
        ...tgsMovedIn,
      ],
      mask
    );
    await this.applyNotificationConfigurationsDiff(
      physicalId,
      next.NotificationConfigurations,
      prev.NotificationConfigurations
    );

    const launchTemplate = this.buildLaunchTemplate(properties);
    const vpcZoneIdentifier = this.joinVpcZoneIdentifier(properties['VPCZoneIdentifier']);

    // UpdateAutoScalingGroup treats an absent field as no change; CloudFormation resets only some
    // removed properties, so keep the others unsent.
    const healthCheckTypeInput = properties['HealthCheckType'] as string | undefined;
    const healthCheckGracePeriodInput =
      properties['HealthCheckGracePeriod'] != null
        ? Number(properties['HealthCheckGracePeriod'])
        : undefined;
    const cooldownRaw = properties['Cooldown'] ?? properties['DefaultCooldown'];
    const defaultCooldownInput = cooldownRaw != null ? Number(cooldownRaw) : undefined;
    const terminationPoliciesInput = properties['TerminationPolicies'] as string[] | undefined;
    const newInstancesProtectedInput = properties['NewInstancesProtectedFromScaleIn'] as
      | boolean
      | undefined;
    const capacityRebalanceInput = properties['CapacityRebalance'] as boolean | undefined;
    const maxInstanceLifetimeInput = clearOnUpdateRemoval(
      properties['MaxInstanceLifetime'] != null
        ? Number(properties['MaxInstanceLifetime'])
        : undefined,
      previousProperties['MaxInstanceLifetime'] != null
        ? Number(previousProperties['MaxInstanceLifetime'])
        : undefined,
      0
    );
    const desiredCapacityTypeInput = properties['DesiredCapacityType'] as string | undefined;
    const defaultInstanceWarmupInput =
      properties['DefaultInstanceWarmup'] != null
        ? Number(properties['DefaultInstanceWarmup'])
        : undefined;
    const instanceMaintenancePolicyInput = properties['InstanceMaintenancePolicy'] as
      | InstanceMaintenancePolicy
      | undefined;
    const capacityReservationSpecInput = properties['CapacityReservationSpecification'] as
      | CapacityReservationSpecification
      | undefined;
    const availabilityZoneDistributionInput = properties['AvailabilityZoneDistribution'] as
      | AvailabilityZoneDistribution
      | undefined;
    const deletionProtectionInput = properties['DeletionProtection'] as
      | DeletionProtection
      | undefined;
    const placementGroupInput = clearOnUpdateRemoval(
      properties['PlacementGroup'] as string | undefined,
      previousProperties['PlacementGroup'] as string | undefined,
      ''
    );
    const instanceLifecyclePolicyInput = properties['InstanceLifecyclePolicy'] as
      | InstanceLifecyclePolicy
      | undefined;
    const zones = zoneMembers(
      properties,
      context?.desiredFromAwsReadback === true || context?.replayingState === true,
      previousProperties
    );
    const previousImpairmentPolicy = previousProperties['AvailabilityZoneImpairmentPolicy'];
    const previousImpairedBehavior =
      typeof previousImpairmentPolicy === 'object' && previousImpairmentPolicy !== null
        ? (previousImpairmentPolicy as Record<string, unknown>)['ImpairedZoneHealthCheckBehavior']
        : undefined;
    const availabilityZoneImpairmentPolicyInput =
      clearOnUpdateRemoval<AvailabilityZoneImpairmentPolicy>(
        properties['AvailabilityZoneImpairmentPolicy'] as
          | AvailabilityZoneImpairmentPolicy
          | undefined,
        previousImpairmentPolicy as AvailabilityZoneImpairmentPolicy | undefined,
        {
          ZonalShiftEnabled: false,
          ...(typeof previousImpairedBehavior === 'string' && {
            ImpairedZoneHealthCheckBehavior:
              previousImpairedBehavior as AvailabilityZoneImpairmentPolicy['ImpairedZoneHealthCheckBehavior'],
          }),
        }
      );

    // Scheduled actions resize the group, so with IgnoreUnmodifiedGroupSizeProperties send only
    // sizes the template changed.
    const ignoreUnmodifiedSize = ignoresUnmodifiedGroupSize(context?.updatePolicy);
    const sendSize = (key: 'MinSize' | 'MaxSize' | 'DesiredCapacity'): boolean =>
      properties[key] != null &&
      !(ignoreUnmodifiedSize && sizeUnchanged(properties[key], previousProperties[key]));

    await this.getClient().send(
      new UpdateAutoScalingGroupCommand({
        AutoScalingGroupName: physicalId,
        ...(sendSize('MinSize') && { MinSize: Number(properties['MinSize']) }),
        ...(sendSize('MaxSize') && { MaxSize: Number(properties['MaxSize']) }),
        ...(sendSize('DesiredCapacity') && {
          DesiredCapacity: Number(properties['DesiredCapacity']),
        }),
        ...(launchTemplate && { LaunchTemplate: launchTemplate }),
        ...(properties['MixedInstancesPolicy'] !== undefined && {
          MixedInstancesPolicy: (context?.desiredFromAwsReadback === true
            ? mixedInstancesPolicyFromReadback(
                properties['MixedInstancesPolicy'],
                previousProperties['MixedInstancesPolicy']
              )
            : properties['MixedInstancesPolicy']) as never,
        }),
        ...(vpcZoneIdentifier !== undefined && { VPCZoneIdentifier: vpcZoneIdentifier }),
        ...(zones.AvailabilityZones !== undefined && {
          AvailabilityZones: zones.AvailabilityZones,
        }),
        ...(zones.AvailabilityZoneIds !== undefined && {
          AvailabilityZoneIds: zones.AvailabilityZoneIds,
        }),
        ...(placementGroupInput !== undefined && { PlacementGroup: placementGroupInput }),
        ...(instanceLifecyclePolicyInput !== undefined && {
          InstanceLifecyclePolicy: instanceLifecyclePolicyInput,
        }),
        ...(healthCheckTypeInput !== undefined && {
          HealthCheckType: healthCheckTypeInput,
        }),
        ...(healthCheckGracePeriodInput !== undefined && {
          HealthCheckGracePeriod: healthCheckGracePeriodInput,
        }),
        ...(defaultCooldownInput !== undefined && {
          DefaultCooldown: defaultCooldownInput,
        }),
        ...(terminationPoliciesInput !== undefined && {
          TerminationPolicies: terminationPoliciesInput,
        }),
        ...(newInstancesProtectedInput !== undefined && {
          NewInstancesProtectedFromScaleIn: newInstancesProtectedInput,
        }),
        ...(capacityRebalanceInput !== undefined && {
          CapacityRebalance: capacityRebalanceInput,
        }),
        ...(properties['ServiceLinkedRoleARN'] !== undefined && {
          ServiceLinkedRoleARN: properties['ServiceLinkedRoleARN'] as string,
        }),
        ...(maxInstanceLifetimeInput !== undefined && {
          MaxInstanceLifetime: maxInstanceLifetimeInput,
        }),
        ...(properties['Context'] !== undefined && {
          Context: properties['Context'] as string,
        }),
        ...(desiredCapacityTypeInput !== undefined && {
          DesiredCapacityType: desiredCapacityTypeInput,
        }),
        ...(defaultInstanceWarmupInput !== undefined && {
          DefaultInstanceWarmup: defaultInstanceWarmupInput,
        }),
        ...(availabilityZoneDistributionInput !== undefined && {
          AvailabilityZoneDistribution: availabilityZoneDistributionInput,
        }),
        ...(availabilityZoneImpairmentPolicyInput !== undefined && {
          AvailabilityZoneImpairmentPolicy: availabilityZoneImpairmentPolicyInput,
        }),
        ...(properties['SkipZonalShiftValidation'] !== undefined && {
          SkipZonalShiftValidation: properties['SkipZonalShiftValidation'] as boolean,
        }),
        ...(capacityReservationSpecInput !== undefined && {
          CapacityReservationSpecification: capacityReservationSpecInput,
        }),
        ...(instanceMaintenancePolicyInput !== undefined && {
          InstanceMaintenancePolicy: instanceMaintenancePolicyInput,
        }),
        ...(deletionProtectionInput !== undefined && {
          DeletionProtection: deletionProtectionInput,
        }),
      })
    );

    this.logger.debug(`Successfully updated AutoScalingGroup ${logicalId}`);

    const arn = await this.fetchArn(physicalId, mask);
    const attributes: Record<string, unknown> = {};
    if (arn) attributes['Arn'] = arn;
    if (launchTemplate?.LaunchTemplateId) {
      attributes['LaunchTemplateID'] = launchTemplate.LaunchTemplateId;
    }
    result = {
      physicalId,
      wasReplaced: false,
      attributes,
      ...keptFields(resourceType, properties),
    };
  } catch (error) {
    if (error instanceof ResourceUpdateNotSupportedError) throw error;
    throw this.wrapUpdateError(error, resourceType, logicalId, physicalId, mask);
  }
  if (refresh.kind === 'rolling' || refresh.kind === 'instance-refresh') {
    await runInstanceRefresh(this, {
      logicalId,
      physicalId,
      resourceType,
      selection: refresh,
      properties,
      replayingState: context?.replayingState === true,
      markUnsettled: context?.markUnsettled,
      startedAt,
      mask,
      rollingSignals: context?.rollingSignals,
    });
  }
  return result;
}

/** A recorded {{resolve:...}} size reads as NaN, so it always counts as changed and is re-sent. */
function sizeUnchanged(desired: unknown, previous: unknown): boolean {
  return previous != null && Number(desired) === Number(previous);
}
