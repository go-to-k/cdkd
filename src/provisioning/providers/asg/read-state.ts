import type { ASGProvider } from '../asg-provider.js';
import {
  DescribeLifecycleHooksCommand,
  DescribeTrafficSourcesCommand,
  DescribeNotificationConfigurationsCommand,
} from '@aws-sdk/client-auto-scaling';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { normalizeAwsTagsToCfn, resolveExplicitPhysicalId } from '../../import-helpers.js';
import type {
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
} from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import { coerceCfnBoolean } from '../../config-shape.js';
import { type LateReadListMember, withLateReadListMember } from '../../late-read-list-members.js';
import {
  isFoldableMetricsEntry,
  ALL_GROUP_METRICS,
  foldMetricsCollection,
  mapEnabledMetricsToCfn,
  mapLifecycleHooksToCfn,
  mapTrafficSourcesToCfn,
  mapNotificationsToCfn,
} from './shared.js';

/** Template baselines carry String sizes, and can carry a tag's flag as text: fold both sides. */
export function canonicalizeDriftProperties(
  this: ASGProvider,
  resourceType: string,
  properties: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType !== 'AWS::AutoScaling::AutoScalingGroup') return properties;
  let out = properties;
  const set = (key: string, value: unknown): void => {
    if (out === properties) out = { ...properties };
    out[key] = value;
  };
  for (const key of ['MinSize', 'MaxSize', 'DesiredCapacity']) {
    if (typeof properties[key] === 'number') set(key, String(properties[key]));
  }
  const tags = properties['Tags'];
  if (Array.isArray(tags) && tags.some((tag) => typeof flagOf(tag) === 'string')) {
    set(
      'Tags',
      tags.map((tag: unknown) => {
        const flag = coerceCfnBoolean(flagOf(tag));
        return flag === undefined ? tag : { ...(tag as object), PropagateAtLaunch: flag };
      })
    );
  }
  const key = 'MetricsCollection';
  const metrics = properties[key];
  // Fold only fully readable lists: an unreadable Metrics would read as ALL, and --accept would
  // persist it.
  if (!Array.isArray(metrics) || !metrics.every(isFoldableMetricsEntry)) return out;
  const folded = foldMetricsCollection(metrics);
  if (JSON.stringify(folded) === JSON.stringify(metrics)) return out;
  set(key, folded);
  return out;
}

const flagOf = (tag: unknown): unknown =>
  isPlainRecord(tag) ? tag['PropagateAtLaunch'] : undefined;

const TAG_FLAG: LateReadListMember = {
  list: 'Tags',
  id: 'Key',
  member: 'PropagateAtLaunch',
  unset: false,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Rewrite only the baseline, and only by adding what it lacks, so --accept persists nothing new and
 * --revert never disables a metric.
 */
export async function canonicalizeDriftPair(
  this: ASGProvider,
  resourceType: string,
  recordedBaseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown> = {}
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  if (resourceType !== 'AWS::AutoScaling::AutoScalingGroup') {
    return { baseline: recordedBaseline, aws };
  }
  const key = 'MetricsCollection';
  const template = canonicalizeDriftProperties.call(this, resourceType, properties);
  const baseline = withLateReadListMember(recordedBaseline, aws, template, TAG_FLAG);
  const unchanged = { baseline, aws };
  const recorded = baseline[key];
  if (!Array.isArray(recorded) || !recorded.every(isFoldableMetricsEntry)) return unchanged;
  const folded = foldMetricsCollection(recorded);
  if (folded.every((e) => e.Metrics !== undefined)) return unchanged;
  const live = aws[key];
  const liveBy = new Map<string, string[]>();
  if (Array.isArray(live) && live.every(isFoldableMetricsEntry)) {
    for (const e of foldMetricsCollection(live)) liveBy.set(e.Granularity, e.Metrics ?? []);
  }
  const expanded = folded.map((e) =>
    e.Metrics !== undefined
      ? e
      : {
          Granularity: e.Granularity,
          Metrics: [
            ...new Set([...ALL_GROUP_METRICS, ...(liveBy.get(e.Granularity) ?? [])]),
          ].sort(),
        }
  );
  return { baseline: { ...baseline, [key]: expanded }, aws };
}

export async function getAttribute(
  this: ASGProvider,
  physicalId: string,
  _resourceType: string,
  attributeName: string,
  logicalId: string
): Promise<unknown> {
  const group = await this.describeGroup(physicalId);
  if (!group) {
    throw new ProvisioningError(
      `AutoScalingGroup ${physicalId} not found while resolving attribute ${attributeName}`,
      'AWS::AutoScaling::AutoScalingGroup',
      logicalId,
      physicalId
    );
  }
  switch (attributeName) {
    case 'Arn':
    case 'AutoScalingGroupARN':
      return group.AutoScalingGroupARN ?? '';
    case 'LaunchConfigurationName':
      return group.LaunchConfigurationName ?? '';
    case 'LaunchTemplateID':
    case 'LaunchTemplateId':
      return group.LaunchTemplate?.LaunchTemplateId ?? '';
    default:
      return '';
  }
}

/**
 * A describe error, ValidationError included, proves nothing about absence, so it must propagate
 * rather than return null.
 */
export async function importGroup(
  this: ASGProvider,
  input: ResourceImportInput
): Promise<ResourceImportResult | null> {
  if (input.resourceType !== 'AWS::AutoScaling::AutoScalingGroup') return null;
  const groupName = resolveExplicitPhysicalId(input, 'AutoScalingGroupName');
  if (groupName === undefined) return null;
  const group = await this.describeGroup(groupName);
  // Exact match only: the id is recorded as the physical id that later writes send.
  if (group?.AutoScalingGroupName !== groupName) return null;
  const attributes: Record<string, unknown> = {};
  if (group.AutoScalingGroupARN) {
    attributes['Arn'] = group.AutoScalingGroupARN;
    attributes['AutoScalingGroupARN'] = group.AutoScalingGroupARN;
  }
  if (group.LaunchTemplate?.LaunchTemplateId) {
    attributes['LaunchTemplateID'] = group.LaunchTemplate.LaunchTemplateId;
  }
  return { physicalId: groupName, attributes };
}

/** A sub-read failure other than not-found must throw: a [] placeholder would read as a removal. */
export async function readCurrentState(
  this: ASGProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  const groupPromise = (async () => {
    try {
      return await this.describeGroup(physicalId);
    } catch (err) {
      // Return null, not the gone sentinel: a ValidationError with matching text proves nothing
      // about absence.
      if (this.isNotFoundError(err)) return null;
      throw err;
    }
  })();

  const lifecycleHooksPromise = this.getClient()
    .send(new DescribeLifecycleHooksCommand({ AutoScalingGroupName: physicalId }))
    .then((r) => r.LifecycleHooks ?? [])
    .catch((err: unknown) => {
      if (this.isNotFoundError(err)) return [];
      throw err;
    });

  const trafficSourcesPromise = this.getClient()
    .send(new DescribeTrafficSourcesCommand({ AutoScalingGroupName: physicalId }))
    .then((r) => r.TrafficSources ?? [])
    .catch((err: unknown) => {
      if (this.isNotFoundError(err)) return [];
      throw err;
    });

  const notificationsPromise = this.getClient()
    .send(new DescribeNotificationConfigurationsCommand({ AutoScalingGroupNames: [physicalId] }))
    .then((r) => r.NotificationConfigurations ?? [])
    .catch((err: unknown) => {
      if (this.isNotFoundError(err)) return [];
      throw err;
    });

  const [groupRead, ...subReads] = await Promise.allSettled([
    groupPromise,
    lifecycleHooksPromise,
    trafficSourcesPromise,
    notificationsPromise,
  ]);
  if (groupRead.status === 'rejected') throw groupRead.reason;
  const group = groupRead.value;
  if (group === null) return undefined;
  if (!group) return RESOURCE_NOT_FOUND;
  const failed = subReads.find((r) => r.status === 'rejected');
  if (failed !== undefined) throw failed.reason;
  const lifecycleHooks = await lifecycleHooksPromise;
  const trafficSources = await trafficSourcesPromise;
  const notifications = await notificationsPromise;

  const result: Record<string, unknown> = {};
  if (group.AutoScalingGroupName !== undefined) {
    result['AutoScalingGroupName'] = group.AutoScalingGroupName;
  }
  if (group.LaunchTemplate) {
    const lt: Record<string, unknown> = {};
    if (group.LaunchTemplate.LaunchTemplateId !== undefined) {
      lt['LaunchTemplateId'] = group.LaunchTemplate.LaunchTemplateId;
    }
    if (group.LaunchTemplate.LaunchTemplateName !== undefined) {
      lt['LaunchTemplateName'] = group.LaunchTemplate.LaunchTemplateName;
    }
    if (group.LaunchTemplate.Version !== undefined) {
      lt['Version'] = group.LaunchTemplate.Version;
    }
    result['LaunchTemplate'] = lt;
  }
  result['MinSize'] = group.MinSize ?? 0;
  result['MaxSize'] = group.MaxSize ?? 0;
  if (group.DesiredCapacity !== undefined) result['DesiredCapacity'] = group.DesiredCapacity;
  if (group.VPCZoneIdentifier !== undefined && group.VPCZoneIdentifier !== '') {
    result['VPCZoneIdentifier'] = group.VPCZoneIdentifier.split(',').map((s) => s.trim());
  } else {
    result['VPCZoneIdentifier'] = [];
  }
  result['AvailabilityZones'] = group.AvailabilityZones ?? [];
  result['AvailabilityZoneIds'] = group.AvailabilityZoneIds ?? [];
  if (group.PlacementGroup !== undefined && group.PlacementGroup !== '') {
    result['PlacementGroup'] = group.PlacementGroup;
  }
  if (group.InstanceLifecyclePolicy !== undefined) {
    result['InstanceLifecyclePolicy'] = group.InstanceLifecyclePolicy;
  }
  if (group.HealthCheckType !== undefined) result['HealthCheckType'] = group.HealthCheckType;
  if (group.HealthCheckGracePeriod !== undefined) {
    result['HealthCheckGracePeriod'] = group.HealthCheckGracePeriod;
  }
  if (group.DefaultCooldown !== undefined) {
    result['Cooldown'] = group.DefaultCooldown;
  }
  result['NewInstancesProtectedFromScaleIn'] = group.NewInstancesProtectedFromScaleIn ?? false;
  result['TerminationPolicies'] = group.TerminationPolicies ?? [];
  result['CapacityRebalance'] = group.CapacityRebalance ?? false;
  if (group.ServiceLinkedRoleARN !== undefined) {
    result['ServiceLinkedRoleARN'] = group.ServiceLinkedRoleARN;
  }
  if (group.MaxInstanceLifetime !== undefined) {
    result['MaxInstanceLifetime'] = group.MaxInstanceLifetime;
  }
  result['LoadBalancerNames'] = group.LoadBalancerNames ?? [];
  result['TargetGroupARNs'] = group.TargetGroupARNs ?? [];
  if (group.Context !== undefined) result['Context'] = group.Context;
  if (group.DesiredCapacityType !== undefined) {
    result['DesiredCapacityType'] = group.DesiredCapacityType;
  }
  if (group.DefaultInstanceWarmup !== undefined) {
    result['DefaultInstanceWarmup'] = group.DefaultInstanceWarmup;
  }
  if (group.MixedInstancesPolicy !== undefined) {
    result['MixedInstancesPolicy'] = group.MixedInstancesPolicy;
  }
  if (group.AvailabilityZoneDistribution !== undefined) {
    result['AvailabilityZoneDistribution'] = group.AvailabilityZoneDistribution;
  }
  if (group.AvailabilityZoneImpairmentPolicy !== undefined) {
    result['AvailabilityZoneImpairmentPolicy'] = group.AvailabilityZoneImpairmentPolicy;
  }
  if (group.CapacityReservationSpecification !== undefined) {
    result['CapacityReservationSpecification'] = group.CapacityReservationSpecification;
  }
  if (group.InstanceMaintenancePolicy !== undefined) {
    result['InstanceMaintenancePolicy'] = group.InstanceMaintenancePolicy;
  }
  if (group.DeletionProtection !== undefined) {
    result['DeletionProtection'] = group.DeletionProtection;
  } else {
    result['DeletionProtection'] = 'none';
  }
  const flags = new Map((group.Tags ?? []).map((tag) => [tag.Key, tag.PropagateAtLaunch]));
  result['Tags'] = normalizeAwsTagsToCfn(group.Tags).map((tag) => ({
    ...tag,
    PropagateAtLaunch: flags.get(tag.Key) ?? false,
  }));

  result['MetricsCollection'] = mapEnabledMetricsToCfn(group.EnabledMetrics);
  result['LifecycleHookSpecificationList'] = mapLifecycleHooksToCfn(lifecycleHooks);
  // elbv2 / elb stay out of TrafficSources (TargetGroupARNs / LoadBalancerNames own them), else
  // revert double-attaches and reads drift falsely.
  const dedupedTrafficSources = trafficSources.filter((t) => {
    if (t.Identifier === undefined) return false;
    if (t.Type === 'elbv2' || t.Type === 'elb') return false;
    return true;
  });
  result['TrafficSources'] = mapTrafficSourcesToCfn(dedupedTrafficSources);
  result['NotificationConfigurations'] = mapNotificationsToCfn(notifications);

  return result;
}
