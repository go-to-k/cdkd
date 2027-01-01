import {
  EMRClient,
  type Cluster,
  type JobFlowInstancesConfig,
  type InstanceGroup,
  type InstanceFleet,
  type InstanceGroupConfig,
  type InstanceFleetConfig,
  type InstanceRoleType,
  type InstanceFleetType,
  type ManagedScalingPolicy,
  type AutoTerminationPolicy,
} from '@aws-sdk/client-emr';
import type { SdkWaitDeadline } from '../resource-timeout-registry.js';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import type { DeleteContext } from '../region-check.js';
import {
  ProtectionFlipRegistry,
  type ProtectionFlipRecord,
} from './deletion-protection-compensation.js';
import type { MaskerFn } from '../masked-retry-logger.js';
import type {
  CreateContext,
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  ResourceImportInput,
  ResourceImportResult,
  UpdateContext,
  ResourceNotFound,
  ResourceIdentityVerdict,
  ReadCurrentStateContext,
} from '../../types/resource.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { projectDeclaredDriftPair } from '../drift-declared-projection.js';
import type { DriftOnlyReadKeysSource } from '../drift-only-read-keys.js';
import {
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  MUTABLE_TOP_LEVEL_PROPS,
  LEFT_IN_PLACE_ON_REMOVAL,
  type InstancesInPlacePlan,
  type InstancesTargets,
} from './emr-cluster/shared.js';
import {
  wrapStatusReasonError,
  wrapCaughtError,
  cleanupFailureText,
  getClient,
  getCreateClient,
} from './emr-cluster/core.js';
import {
  create,
  createPreflight,
  toJobFlowInstancesConfig,
  toInstanceGroupConfig,
  toInstanceFleetConfig,
  toManagedScalingPolicy,
  toAutoTerminationPolicy,
} from './emr-cluster/create.js';
import {
  resolveInstancesTargets,
  applyInstancesResizes,
  update,
  applyTagDiff,
} from './emr-cluster/update.js';
import {
  deleteImpl,
  deleteOnce,
  describeForPoll,
  waitForClusterReady,
  waitForClusterTerminated,
} from './emr-cluster/delete.js';
import {
  buildAttributes,
  getAttribute,
  isSameResource,
  readClusterIdentity,
  importImpl,
  describeClusterOrUndefined,
  readCurrentState,
  readUnsettled,
  listInstanceGroups,
  listInstanceFleets,
  reverseInstancesToCfn,
  reverseInstanceGroup,
  reverseInstanceFleet,
} from './emr-cluster/read-state.js';
import { completeEmrDriftBaseline, KERBEROS_UNREAD_PATHS } from './emr-cluster/readback.js';
import {
  inTemplateOrder,
  withEbsFolded,
  withoutUnnamedApplications,
  withoutUnreadKerberos,
  withScalerOwnedSizes,
  withScalingPoliciesAsSent,
} from './emr-cluster/drift-pair.js';
import {
  declaresList,
  EMR_DECLARED_LIST_KEYS,
  EMR_LIST_FILLED_DEFAULTS,
} from './emr-cluster/steps-readback.js';
export {
  resetEMRClusterCreateRetryStateForTests,
  emrClusterProtectionSite,
} from './emr-cluster/shared.js';
import { type FailedReads, type OnInterrupt } from '../status-read-again.js';

const EMR_DECLARED_POLICY_KEYS: readonly string[] = [
  'AutoTerminationPolicy',
  'ManagedScalingPolicy',
];

const undeclaredPolicyKeys = (properties: Record<string, unknown> | undefined): string[] =>
  EMR_DECLARED_POLICY_KEYS.filter((key) => properties?.[key] == null);

const isEmptyPolicy = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length === 0;

/**
 * For a policy the template does not declare, a key missing on the AWS side means unset; `{}` is
 * the declared read's spelling of unset.
 */
function withUndeclaredPoliciesAsUnset(
  pair: { baseline: Record<string, unknown>; aws: Record<string, unknown> },
  properties: Record<string, unknown> | undefined
): { baseline: Record<string, unknown>; aws: Record<string, unknown> } {
  let aws = pair.aws;
  for (const key of undeclaredPolicyKeys(properties)) {
    const recorded = Object.hasOwn(pair.baseline, key) && pair.baseline[key] !== undefined;
    if (!recorded && Object.hasOwn(aws, key) && isEmptyPolicy(aws[key])) {
      if (aws === pair.aws) aws = { ...pair.aws };
      delete aws[key];
    }
  }
  return aws === pair.aws ? pair : { baseline: pair.baseline, aws };
}

const CLUSTER_READBACK_KEYS = [
  'AutoScalingRole',
  'Configurations',
  'CustomAmiId',
  'EbsRootVolumeIops',
  'EbsRootVolumeSize',
  'EbsRootVolumeThroughput',
  'Instances',
  'JobFlowRole',
  'KerberosAttributes',
  'LogUri',
  'MonitoringConfiguration',
  'Name',
  'OSReleaseLabel',
  'PlacementGroupConfigs',
  'ReleaseLabel',
  'ScaleDownBehavior',
  'SecurityConfiguration',
  'ServiceRole',
  'SessionEnabled',
  'StepConcurrencyLevel',
  'Tags',
  'VisibleToAllUsers',
] as const;

export class EMRClusterProvider implements ResourceProvider, DriftOnlyReadKeysSource {
  client: EMRClient | undefined;
  createClient: EMRClient | undefined;
  readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('EMRClusterProvider');
  readonly protectionFlips = new ProtectionFlipRegistry();

  readonly pollIntervalMs: number;
  readonly maxWaitMs: number;

  constructor(options?: { pollIntervalMs?: number; maxWaitMs?: number }) {
    this.pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.maxWaitMs = options?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  }

  wrapStatusReasonError(
    mask: MaskerFn | undefined,
    reason: { code?: string | undefined; message?: string | undefined } | undefined,
    fallback: string,
    build: (text: string, cause: Error | undefined) => ProvisioningError
  ): ProvisioningError {
    return wrapStatusReasonError.call(this, mask, reason, fallback, build);
  }

  wrapCaughtError(
    mask: MaskerFn | undefined,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    return wrapCaughtError.call(this, mask, error, build);
  }

  cleanupFailureText(head: string, error: unknown, mask: MaskerFn | undefined): string {
    return cleanupFailureText.call(this, head, error, mask);
  }

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::EMR::Cluster',
      new Set([
        'AdditionalInfo',
        'Applications',
        'AutoScalingRole',
        'AutoTerminationPolicy',
        'BootstrapActions',
        'Configurations',
        'CustomAmiId',
        'EbsRootVolumeIops',
        'EbsRootVolumeSize',
        'EbsRootVolumeThroughput',
        'Instances',
        'JobFlowRole',
        'KerberosAttributes',
        'LogEncryptionKmsKeyId',
        'LogUri',
        'ManagedScalingPolicy',
        'MonitoringConfiguration',
        'Name',
        'OSReleaseLabel',
        'PlacementGroupConfigs',
        'ReleaseLabel',
        'ScaleDownBehavior',
        'SecurityConfiguration',
        'ServiceRole',
        'SessionEnabled',
        'StepConcurrencyLevel',
        'Steps',
        'Tags',
        'VisibleToAllUsers',
      ]),
    ],
  ]);

  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::EMR::Cluster',
      new Set([
        ...[...(this.handledProperties.get('AWS::EMR::Cluster') ?? [])].filter(
          (key) => !MUTABLE_TOP_LEVEL_PROPS.has(key)
        ),
        'Tags',
        'VisibleToAllUsers',
        'ManagedScalingPolicy',
        'AutoTerminationPolicy',
        ...LEFT_IN_PLACE_ON_REMOVAL,
      ]),
    ],
  ]);

  getClient(): EMRClient {
    return getClient.call(this);
  }

  getCreateClient(): EMRClient {
    return getCreateClient.call(this);
  }

  /**
   * One poll past the ceiling: the engine's deadline does not cancel, and must not beat the
   * internal timeout and rollback.
   */
  getMinResourceTimeoutMs(): number {
    return this.maxWaitMs + this.pollIntervalMs;
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  toJobFlowInstancesConfig(
    config: Record<string, unknown> | undefined,
    omittedKeepAlive?: boolean
  ): JobFlowInstancesConfig | undefined {
    return toJobFlowInstancesConfig.call(this, config, omittedKeepAlive);
  }

  toInstanceGroupConfig(raw: Record<string, unknown>, role: InstanceRoleType): InstanceGroupConfig {
    return toInstanceGroupConfig.call(this, raw, role);
  }

  toInstanceFleetConfig(
    raw: Record<string, unknown>,
    type: InstanceFleetType
  ): InstanceFleetConfig {
    return toInstanceFleetConfig.call(this, raw, type);
  }

  toManagedScalingPolicy(
    config: Record<string, unknown> | undefined
  ): ManagedScalingPolicy | undefined {
    return toManagedScalingPolicy.call(this, config);
  }

  toAutoTerminationPolicy(
    config: Record<string, unknown> | undefined
  ): AutoTerminationPolicy | undefined {
    return toAutoTerminationPolicy.call(this, config);
  }

  resolveInstancesTargets(
    logicalId: string,
    clusterId: string,
    plan: InstancesInPlacePlan
  ): Promise<InstancesTargets> {
    return resolveInstancesTargets.call(this, logicalId, clusterId, plan);
  }

  applyInstancesResizes(
    logicalId: string,
    clusterId: string,
    targets: InstancesTargets,
    deadline: SdkWaitDeadline,
    mask: MaskerFn | undefined
  ): Promise<void> {
    return applyInstancesResizes.call(this, logicalId, clusterId, targets, deadline, mask);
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

  applyTagDiff(
    physicalId: string,
    resourceType: string,
    logicalId: string,
    prevTagsRaw: unknown,
    nextTagsRaw: unknown
  ): Promise<void> {
    return applyTagDiff.call(this, physicalId, resourceType, logicalId, prevTagsRaw, nextTagsRaw);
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

  deleteOnce(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    context: DeleteContext | undefined,
    flip: ProtectionFlipRecord
  ): Promise<void> {
    return deleteOnce.call(this, logicalId, physicalId, resourceType, context, flip);
  }

  describeForPoll(
    clusterId: string,
    transientState: FailedReads,
    onInterrupt: OnInterrupt
  ): Promise<Cluster | undefined> {
    return describeForPoll.call(this, clusterId, transientState, onInterrupt);
  }

  waitForClusterReady(
    clusterId: string,
    logicalId: string,
    resourceType: string,
    mask?: MaskerFn
  ): Promise<Cluster> {
    return waitForClusterReady.call(this, clusterId, logicalId, resourceType, mask);
  }

  waitForClusterTerminated(
    clusterId: string,
    logicalId: string,
    resourceType: string,
    mask?: MaskerFn
  ): Promise<void> {
    return waitForClusterTerminated.call(this, clusterId, logicalId, resourceType, mask);
  }

  buildAttributes(cluster: Cluster | undefined): Record<string, unknown> {
    return buildAttributes.call(this, cluster);
  }

  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return getAttribute.call(this, physicalId, _resourceType, attributeName);
  }

  isSameResource(
    journaledPhysicalId: string,
    record: { physicalId: string },
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<ResourceIdentityVerdict> {
    return isSameResource.call(this, journaledPhysicalId, record, resourceType, context);
  }

  readClusterIdentity(clusterId: string): Promise<{ id: string } | undefined> {
    return readClusterIdentity.call(this, clusterId);
  }

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  describeClusterOrUndefined(clusterId: string): Promise<Cluster | undefined> {
    return describeClusterOrUndefined.call(this, clusterId);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return CLUSTER_READBACK_KEYS;
  }

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, _resourceType, properties, context);
  }

  getDriftAbsentMeansDefaultKeys(
    _resourceType: string,
    properties: Record<string, unknown>
  ): readonly string[] {
    return undeclaredPolicyKeys(properties);
  }

  getDriftOnlyReadKeys(
    _resourceType: string,
    properties: Record<string, unknown>
  ): readonly string[] {
    return undeclaredPolicyKeys(properties);
  }

  readUnsettled(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readUnsettled.call(this, physicalId, logicalId, resourceType, names, recordedProperties);
  }

  canonicalizeUnsettledProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): Record<string, unknown> {
    return withEbsFolded(withScalingPoliciesAsSent(properties));
  }

  canonicalizeDriftPair(
    _resourceType: string,
    baseline: Record<string, unknown>,
    aws: Record<string, unknown>,
    properties?: Record<string, unknown>
  ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
    const base = withEbsFolded(
      inTemplateOrder(withScalingPoliciesAsSent(withoutUnreadKerberos(baseline)), properties)
    );
    const read = withEbsFolded(withoutUnnamedApplications(aws, base));
    const completed = withScalerOwnedSizes(completeEmrDriftBaseline(base, read), read, properties);
    const policies = withUndeclaredPoliciesAsUnset(
      projectDeclaredDriftPair(
        EMR_DECLARED_POLICY_KEYS,
        completed,
        read,
        properties,
        undefined,
        true
      ),
      properties
    );
    return Promise.resolve(
      projectDeclaredDriftPair(
        EMR_DECLARED_LIST_KEYS,
        policies.baseline,
        policies.aws,
        properties,
        EMR_LIST_FILLED_DEFAULTS,
        true
      )
    );
  }

  getDriftUnknownPaths(_resourceType: string, properties?: Record<string, unknown>): string[] {
    return [
      ...(properties === undefined || Object.keys(properties).length === 0
        ? EMR_DECLARED_POLICY_KEYS
        : []),
      'AdditionalInfo',
      'Instances.HadoopVersion',
      ...KERBEROS_UNREAD_PATHS,
      ...(properties === undefined || Object.keys(properties).length === 0
        ? EMR_DECLARED_LIST_KEYS
        : EMR_DECLARED_LIST_KEYS.filter((key) => !declaresList(properties, key))),
    ];
  }

  listInstanceGroups(clusterId: string): Promise<InstanceGroup[]> {
    return listInstanceGroups.call(this, clusterId);
  }

  listInstanceFleets(clusterId: string): Promise<InstanceFleet[]> {
    return listInstanceFleets.call(this, clusterId);
  }

  reverseInstancesToCfn(
    cluster: Cluster,
    instanceGroups: InstanceGroup[],
    instanceFleets: InstanceFleet[],
    recorded?: unknown
  ): Record<string, unknown> {
    return reverseInstancesToCfn.call(this, cluster, instanceGroups, instanceFleets, recorded);
  }

  reverseInstanceGroup(g: InstanceGroup): Record<string, unknown> {
    return reverseInstanceGroup.call(this, g);
  }

  reverseInstanceFleet(f: InstanceFleet): Record<string, unknown> {
    return reverseInstanceFleet.call(this, f);
  }
}
