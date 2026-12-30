import {
  AutoScalingClient,
  DescribeAutoScalingGroupsCommand,
  type DescribeAutoScalingGroupsCommandOutput,
  type Tag as ASGTag,
  type LaunchTemplateSpecification,
  type AutoScalingGroup,
} from '@aws-sdk/client-auto-scaling';
import { EC2Client } from '@aws-sdk/client-ec2';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import { readAbsenceInRegion } from '../resource-absence.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  CreateContext,
  UpdateContext,
  SecretMasker,
  ResourceNotFound,
  ResourceImportInput,
  ResourceImportResult,
} from '../../types/resource.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import {
  ProtectionFlipRegistry,
  type ProtectionFlipRecord,
} from './deletion-protection-compensation.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import {
  getClient,
  getCreateClient,
  getEc2Client,
  wrapCaughtError,
  wrapUpdateError,
  buildLaunchTemplate,
  buildTags,
  joinVpcZoneIdentifier,
  describeGroup,
  fetchArn,
  fetchCreatedGroup,
  recreatedCopyIdentity,
  isNotFoundError,
  sleep,
} from './asg/core.js';
import { create, createPreflight, retireFailedCreate } from './asg/create.js';
import { update } from './asg/update.js';
import {
  deleteImpl,
  settleInstanceFlips,
  reEnableLaunchedInstance,
  releaseInstanceFlips,
  deleteGroupUnderCompensation,
  deleteOnce,
  removeInstanceTerminationProtection,
  removeInstanceTerminationProtectionForDelete,
  listGroupInstanceIds,
  waitForGroupDeleted,
} from './asg/delete.js';
import {
  canonicalizeDriftProperties,
  canonicalizeDriftPair,
  getAttribute,
  importGroup,
  readCurrentState,
} from './asg/read-state.js';
import {
  readUpdateLists,
  recordedListRepair,
  applyTagsDiff,
  applyLoadBalancerNamesDiff,
  applyTargetGroupArnsDiff,
  applyMetricsCollectionDiff,
  applyLifecycleHooksDiff,
  applyTrafficSourcesDiff,
  applyNotificationConfigurationsDiff,
  type TrafficSourceEntry,
} from './asg/update-lists.js';
import type { AttachmentKind, ListKind, ListRead } from './asg/shared.js';
import { deadlineRetrySleep, deadlineSleep } from '../../deployment/resource-deadline.js';
export {
  ALL_GROUP_METRICS,
  foldMetricsCollection,
  autoScalingGroupProtectionSite,
  LaunchedInstanceGoneError,
  autoScalingGroupInstanceProtectionSite,
} from './asg/shared.js';

export class ASGProvider implements ResourceProvider {
  asgClient?: AutoScalingClient;
  createClient?: AutoScalingClient;
  ec2Client?: EC2Client;
  readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('ASGProvider');
  readonly protectionFlips = new ProtectionFlipRegistry();
  readonly startedRefreshes = new Map<string, string>();
  readonly removedProtection = new WeakMap<ProtectionFlipRecord, string>();
  readonly instanceProtectionFlips = new ProtectionFlipRegistry();
  /**
   * Keyed by the group's flip record so a re-entered attempt can still restore instances an
   * earlier attempt flipped.
   */
  readonly groupInstanceFlips = new WeakMap<
    ProtectionFlipRecord,
    Map<string, ProtectionFlipRecord>
  >();

  removalDefaults = new Map<string, ReadonlyMap<string, unknown>>([
    [
      'AWS::AutoScaling::AutoScalingGroup',
      new Map<string, unknown>([
        // CloudFormation resets only five members on removal (two in update()); the rest keep
        // their live value, so never add them here.
        ['InstanceMaintenancePolicy', { MinHealthyPercentage: -1, MaxHealthyPercentage: -1 }],
        ['CapacityReservationSpecification', { CapacityReservationPreference: 'default' }],
        ['AvailabilityZoneDistribution', { CapacityDistributionStrategy: 'balanced-best-effort' }],
      ]),
    ],
  ]);

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::AutoScaling::AutoScalingGroup',
      new Set([
        'AutoScalingGroupName',
        'LaunchTemplate',
        'MinSize',
        'MaxSize',
        'DesiredCapacity',
        'VPCZoneIdentifier',
        'AvailabilityZones',
        'AvailabilityZoneIds',
        'PlacementGroup',
        'InstanceLifecyclePolicy',
        'HealthCheckType',
        'HealthCheckGracePeriod',
        'Cooldown',
        'DefaultCooldown',
        'Tags',
        'TerminationPolicies',
        'NewInstancesProtectedFromScaleIn',
        'CapacityRebalance',
        'ServiceLinkedRoleARN',
        'MaxInstanceLifetime',
        'LoadBalancerNames',
        'TargetGroupARNs',
        'MetricsCollection',
        'LifecycleHookSpecificationList',
        'MixedInstancesPolicy',
        'Context',
        'DesiredCapacityType',
        'DefaultInstanceWarmup',
        'TrafficSources',
        'NotificationConfigurations',
        'AvailabilityZoneDistribution',
        'AvailabilityZoneImpairmentPolicy',
        'SkipZonalShiftValidation',
        'CapacityReservationSpecification',
        'InstanceMaintenancePolicy',
        'DeletionProtection',
      ]),
    ],
  ]);

  unhandledByDesign = new Map<string, ReadonlyMap<string, string>>([
    [
      'AWS::AutoScaling::AutoScalingGroup',
      new Map<string, string>([
        [
          'LaunchConfigurationName',
          'AWS Launch Configurations end-of-life 2024-10; use LaunchTemplate instead',
        ],
        [
          'NotificationConfiguration',
          'Legacy singular form; use NotificationConfigurations (plural) which cdkd already wires',
        ],
        [
          'InstanceId',
          'CreateAutoScalingGroup derives a new launch configuration from the instance, and AWS Launch Configurations are end-of-life 2024-10 like LaunchConfigurationName; use LaunchTemplate instead',
        ],
      ]),
    ],
  ]);
  canonicalizeDriftProperties(
    resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return canonicalizeDriftProperties.call(this, resourceType, properties);
  }

  canonicalizeDriftPair(
    resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    return canonicalizeDriftPair.call(this, resourceType, baseline, aws, properties);
  }

  getClient(): AutoScalingClient {
    return getClient.call(this);
  }

  getCreateClient(): AutoScalingClient {
    return getCreateClient.call(this);
  }

  getEc2Client(): EC2Client {
    return getEc2Client.call(this);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  retireFailedCreate(
    groupName: string,
    logicalId: string,
    properties: Record<string, unknown>,
    maskSecrets: SecretMasker,
    waitForGone = true
  ): Promise<string | undefined> {
    return retireFailedCreate.call(
      this,
      groupName,
      logicalId,
      properties,
      maskSecrets,
      waitForGone
    );
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (maskedText: string) => ProvisioningError
  ): ProvisioningError {
    return wrapCaughtError.call(this, mask, error, build);
  }

  wrapUpdateError(
    error: unknown,
    resourceType: string,
    logicalId: string,
    physicalId: string,
    maskSecrets: MaskerFn | undefined
  ): ProvisioningError {
    return wrapUpdateError.call(this, error, resourceType, logicalId, physicalId, maskSecrets);
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, _properties, context);
  }

  settleInstanceFlips(
    logicalId: string,
    groupFlip: ProtectionFlipRecord,
    error: unknown,
    region: string | undefined,
    mask: MaskerFn | undefined
  ): Promise<void> {
    return settleInstanceFlips.call(this, logicalId, groupFlip, error, region, mask);
  }

  reEnableLaunchedInstance(instanceId: string): Promise<void> {
    return reEnableLaunchedInstance.call(this, instanceId);
  }

  releaseInstanceFlips(groupFlip: ProtectionFlipRecord, region: string | undefined): void {
    return releaseInstanceFlips.call(this, groupFlip, region);
  }

  deleteGroupUnderCompensation(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context: DeleteContext | undefined,
    removedValue: () => string | undefined,
    onFlip: (flip: ProtectionFlipRecord) => void
  ): Promise<void> {
    return deleteGroupUnderCompensation.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      context,
      removedValue,
      onFlip
    );
  }

  deleteOnce(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context: DeleteContext | undefined,
    flip: ProtectionFlipRecord
  ): Promise<void> {
    return deleteOnce.call(this, logicalId, physicalId, resourceType, context, flip);
  }

  getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string,
    logicalId: string
  ): Promise<unknown> {
    return getAttribute.call(this, physicalId, _resourceType, attributeName, logicalId);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return AUTO_SCALING_GROUP_READBACK_KEYS;
  }
  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, _resourceType);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importGroup.call(this, input);
  }

  buildLaunchTemplate(
    properties: Record<string, unknown>
  ): LaunchTemplateSpecification | undefined {
    return buildLaunchTemplate.call(this, properties);
  }

  buildTags(groupName: string, properties: Record<string, unknown>): ASGTag[] {
    return buildTags.call(this, groupName, properties);
  }

  joinVpcZoneIdentifier(value: unknown): string | undefined {
    return joinVpcZoneIdentifier.call(this, value);
  }

  describeGroup(groupName: string) {
    return describeGroup.call(this, groupName);
  }

  removeInstanceTerminationProtection(
    groupName: string,
    logicalId: string,
    maskSecrets: SecretMasker,
    alreadyFlipped: Set<string>
  ): Promise<void> {
    return removeInstanceTerminationProtection.call(
      this,
      groupName,
      logicalId,
      maskSecrets,
      alreadyFlipped
    );
  }

  removeInstanceTerminationProtectionForDelete(
    groupName: string,
    logicalId: string,
    groupFlip: ProtectionFlipRecord,
    region: string | undefined
  ): Promise<void> {
    return removeInstanceTerminationProtectionForDelete.call(
      this,
      groupName,
      logicalId,
      groupFlip,
      region
    );
  }

  listGroupInstanceIds(
    groupName: string,
    logicalId: string,
    maskSecrets: SecretMasker
  ): Promise<string[] | undefined> {
    return listGroupInstanceIds.call(this, groupName, logicalId, maskSecrets);
  }

  fetchArn(
    groupName: string,
    maskSecrets: SecretMasker = (text) => text
  ): Promise<string | undefined> {
    return fetchArn.call(this, groupName, maskSecrets);
  }

  fetchCreatedGroup(
    groupName: string,
    maskSecrets: SecretMasker = (text) => text
  ): Promise<AutoScalingGroup | undefined> {
    return fetchCreatedGroup.call(this, groupName, maskSecrets);
  }

  recreatedCopyIdentity(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string; signal?: AbortSignal }
  ): Promise<string | ResourceNotFound | undefined> {
    return recreatedCopyIdentity.call(this, physicalId, resourceType, context);
  }

  isNotFoundError(error: unknown): boolean {
    return isNotFoundError.call(this, error);
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::AutoScaling::AutoScalingGroup') return undefined;
    if (physicalId === '' || physicalId.startsWith('arn:')) return undefined;
    const client = this.getClient();
    return readAbsenceInRegion(
      client,
      context.expectedRegion,
      async () => {
        const r = await client.send(
          new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [physicalId] })
        );
        const groups = r.AutoScalingGroups;
        if (groups === undefined) return undefined;
        if (groups.length === 0) return r.NextToken ? undefined : true;
        return groups.length === 1 && groups[0]!.AutoScalingGroupName === physicalId
          ? false
          : undefined;
      },
      () => false
    );
  }

  waitForGroupDeleted(groupName: string, maxWaitMs?: number): Promise<void> {
    return waitForGroupDeleted.call(this, groupName, maxWaitMs);
  }

  sleep(ms: number): Promise<void> {
    return sleep.call(this, ms);
  }

  readUpdateLists(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    desired: Record<ListKind, unknown>,
    recorded: Record<ListKind, unknown>
  ): Promise<{
    next: Record<ListKind, unknown[]>;
    prev: Record<ListKind, unknown[]>;
    retained: Record<AttachmentKind, string[]>;
  }> {
    return readUpdateLists.call(this, logicalId, physicalId, resourceType, desired, recorded);
  }

  recordedListRepair(kinds: ListKind[], read: Record<ListKind, ListRead>): string {
    return recordedListRepair.call(this, kinds, read);
  }

  applyTagsDiff(physicalId: string, next: unknown[], prev: unknown[]): Promise<void> {
    return applyTagsDiff.call(this, physicalId, next, prev);
  }

  applyLoadBalancerNamesDiff(
    physicalId: string,
    nextNames: string[],
    prevNames: string[],
    movedIn: TrafficSourceEntry[] = [],
    maskSecrets?: SecretMasker
  ): Promise<void> {
    return applyLoadBalancerNamesDiff.call(
      this,
      physicalId,
      nextNames,
      prevNames,
      movedIn,
      maskSecrets
    );
  }

  applyTargetGroupArnsDiff(
    physicalId: string,
    nextArns: string[],
    prevArns: string[],
    maskSecrets?: SecretMasker,
    retainedArns: string[] = [],
    movedIn: TrafficSourceEntry[] = [],
    eitherArns: string[] = []
  ): Promise<void> {
    return applyTargetGroupArnsDiff.call(
      this,
      physicalId,
      nextArns,
      prevArns,
      maskSecrets,
      retainedArns,
      movedIn,
      eitherArns
    );
  }

  private static readonly TG_CONVERGENCE_TIMEOUT_MS = 30_000;
  private static readonly TG_CONVERGENCE_POLL_INTERVAL_MS = 1_000;

  async waitForTargetGroupArnsConvergence(
    physicalId: string,
    expected: Set<string>,
    maskSecrets: SecretMasker = (text) => text,
    either: ReadonlySet<string> = new Set()
  ): Promise<void> {
    const warn = (message: string): void => this.logger.warn(maskSecrets(message));
    const debug = (message: string): void => this.logger.debug(maskSecrets(message));
    const deadlineMs = Date.now() + ASGProvider.TG_CONVERGENCE_TIMEOUT_MS;
    let lastObserved: Set<string> = new Set();
    while (Date.now() < deadlineMs) {
      let resp: DescribeAutoScalingGroupsCommandOutput | undefined;
      try {
        resp = await this.getClient().send(
          new DescribeAutoScalingGroupsCommand({ AutoScalingGroupNames: [physicalId] })
        );
      } catch (err) {
        // A transient poll error must not fail the update: the Attach/Detach already succeeded.
        debug(
          `applyTargetGroupArnsDiff convergence poll: transient error, retrying — ${
            describeAwsFailure(err).detail
          }`
        );
        await deadlineRetrySleep(ASGProvider.TG_CONVERGENCE_POLL_INTERVAL_MS, err);
        continue;
      }
      lastObserved = new Set(resp.AutoScalingGroups?.[0]?.TargetGroupARNs ?? []);
      const seen = lastObserved;
      if (
        [...expected].every((a) => seen.has(a)) &&
        [...seen].every((a) => expected.has(a) || either.has(a))
      ) {
        return;
      }
      await deadlineSleep(ASGProvider.TG_CONVERGENCE_POLL_INTERVAL_MS);
    }
    // Mask each ARN before JSON.stringify: escaping can hide a secret from the whole-line mask.
    const expectedSorted = [...expected].sort().map((a) => maskSecrets(a));
    const observedSorted = [...lastObserved].sort().map((a) => maskSecrets(a));
    warn(
      `applyTargetGroupArnsDiff: TG set did not converge within ${ASGProvider.TG_CONVERGENCE_TIMEOUT_MS}ms for ASG ${physicalId}. expected=${JSON.stringify(expectedSorted)} observed=${JSON.stringify(observedSorted)}`
    );
  }
  applyMetricsCollectionDiff(physicalId: string, next: unknown[], prev: unknown[]): Promise<void> {
    return applyMetricsCollectionDiff.call(this, physicalId, next, prev);
  }

  applyLifecycleHooksDiff(physicalId: string, next: unknown[], prev: unknown[]): Promise<void> {
    return applyLifecycleHooksDiff.call(this, physicalId, next, prev);
  }

  applyTrafficSourcesDiff(
    physicalId: string,
    next: unknown[],
    prev: unknown[],
    maskSecrets?: SecretMasker
  ): Promise<void> {
    return applyTrafficSourcesDiff.call(this, physicalId, next, prev, maskSecrets);
  }

  applyNotificationConfigurationsDiff(
    physicalId: string,
    next: unknown[],
    prev: unknown[]
  ): Promise<void> {
    return applyNotificationConfigurationsDiff.call(this, physicalId, next, prev);
  }
}

const AUTO_SCALING_GROUP_READBACK_KEYS = [
  'AutoScalingGroupName',
  'AvailabilityZoneDistribution',
  'AvailabilityZoneIds',
  'AvailabilityZoneImpairmentPolicy',
  'AvailabilityZones',
  'CapacityRebalance',
  'CapacityReservationSpecification',
  'Context',
  'Cooldown',
  'DefaultInstanceWarmup',
  'DeletionProtection',
  'DesiredCapacity',
  'DesiredCapacityType',
  'HealthCheckGracePeriod',
  'HealthCheckType',
  'InstanceLifecyclePolicy',
  'InstanceMaintenancePolicy',
  'LaunchTemplate',
  'LifecycleHookSpecificationList',
  'LoadBalancerNames',
  'MaxInstanceLifetime',
  'MaxSize',
  'MetricsCollection',
  'MinSize',
  'MixedInstancesPolicy',
  'NewInstancesProtectedFromScaleIn',
  'NotificationConfigurations',
  'PlacementGroup',
  'ServiceLinkedRoleARN',
  'Tags',
  'TargetGroupARNs',
  'TerminationPolicies',
  'TrafficSources',
  'VPCZoneIdentifier',
] as const;
