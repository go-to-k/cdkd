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

/**
 * The policies drift reads with their own `Get*Policy` call: compared as
 * declared when the template declares them (go-to-k/cdkd#6854), and against
 * unset when it does not (go-to-k/cdkd#8554, `withUndeclaredPoliciesAsUnset`).
 */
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
 * go-to-k/cdkd#8554: the drift pair with each policy the template does not
 * declare compared against unset. The read emits an undeclared policy only
 * while one is set, and the drift baseline's value when its `Get*Policy`
 * failed (`readDeclaredPolicies`), so a missing key is an unset policy: drift
 * against a baseline holding one (an accepted policy removed out of band).
 * A `{}` (the declared read's unset spelling) is dropped from the AWS side
 * against a baseline without the key. A policy AWS holds against a baseline
 * without the key is compared by `getDriftAbsentMeansDefaultKeys`, and
 * `drift --revert` removes it.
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

/**
 * SDK Provider for `AWS::EMR::Cluster` (EMR on EC2).
 *
 * The type was `ProvisioningType: NON_PROVISIONABLE` when this provider
 * landed (issue #1043); AWS has since given it Cloud Control handlers, so a
 * property this provider does not handle routes the resource through Cloud
 * Control.
 *
 * Lifecycle — a cluster is a stateful, per-instance-hour-billed resource, so
 * every path is polled to completion:
 *  - `create` → `RunJobFlow` + poll `DescribeCluster` until `WAITING`/`RUNNING`
 *    (the cluster is up and idle / running steps). A `TERMINATED*` terminal
 *    during create is a hard error; the partially-created cluster is
 *    best-effort terminated so it does not bill.
 *  - `update` → the limited mutable surface only: `SetTerminationProtection`
 *    (`Instances.TerminationProtected`), `SetVisibleToAllUsers`,
 *    `ModifyCluster` (`StepConcurrencyLevel`; a removal is warned about and
 *    left in place, issue #1160), managed-scaling / auto-
 *    termination policy APIs, and `AddTags`/`RemoveTags`. Applications,
 *    release label, ... are schema-createOnly and most `Instances` changes
 *    are a registry-rule replacement (issue #5418), so a change that reaches
 *    `update()` anyway is refused with a `--replace` pointer. The `Instances`
 *    members CloudFormation updates in place are applied (go-to-k/cdkd#5422):
 *    `SetUnhealthyNodeReplacement`, and a core / task group's or fleet's
 *    resize and auto-scaling policy through the instance group / fleet
 *    providers' own `update()`, which wait for the resize to settle.
 *  - `delete` → `TerminateJobFlows` + poll until `TERMINATED`. Idempotent on
 *    an already-gone cluster (`assertRegionMatch` guards the region). Honors
 *    termination protection: under `--remove-protection` it flips
 *    `SetTerminationProtection(false)` first (mirroring the EC2/ASG pattern),
 *    and turns it back on if the terminate then fails terminally (#2204).
 *
 * `getMinResourceTimeoutMs()` lifts the deploy engine's per-resource deadline
 * to the polling ceiling (mirrors `CustomResourceProvider` / `FSxFileSystem
 * Provider`), so slow EMR creates/terminates don't require `--resource-timeout`.
 */
export class EMRClusterProvider implements ResourceProvider, DriftOnlyReadKeysSource {
  client: EMRClient | undefined;
  createClient: EMRClient | undefined;
  readonly providerRegion = ambientRegion();
  logger: ConsoleLogger = getLogger().child('EMRClusterProvider');
  /** `--remove-protection` flips, keyed so a re-entered delete keeps them (#2204). */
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

  /**
   * Issue #1160 (`ResourceProvider.removalHandledInUpdate`): every property,
   * each removal handled by `update()` — so the shared caller warns about
   * none of them.
   */
  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::EMR::Cluster',
      new Set([
        // Create-only (a removal replaces), or `Instances`: required; a removed
        // sub-field replaces, except the in-place ones update() handles:
        // `TerminationProtected` is sent as false, `AutoScalingPolicy` is
        // removed, `UnhealthyNodeReplacement` is sent as EMR's default, true
        // (#8006), and a removed fleet capacity is refused (its verdict is
        // dated at update()'s refusal).
        ...[...(this.handledProperties.get('AWS::EMR::Cluster') ?? [])].filter(
          (key) => !MUTABLE_TOP_LEVEL_PROPS.has(key)
        ),
        // Diffed by AddTags / RemoveTags.
        'Tags',
        // Kept, as CloudFormation keeps it (#7506), and named in update()'s
        // own warning (no reset).
        'VisibleToAllUsers',
        // Removed through RemoveManagedScalingPolicy / RemoveAutoTerminationPolicy.
        'ManagedScalingPolicy',
        'AutoTerminationPolicy',
        // Left in place, as CloudFormation leaves it (CFn A/B 2026-10-20),
        // and named in update()'s own warning (no reset).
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
   * Self-reported minimum per-resource timeout: the deploy engine resolves
   * `max(getMinResourceTimeoutMs(), globalCliDefault)` so EMR's slow
   * create/terminate polling fits inside the resource deadline without the
   * user passing `--resource-timeout`.
   *
   * Return the poll ceiling PLUS one poll interval (not exactly `maxWaitMs`):
   * the deploy engine's `withResourceDeadline` is a non-cancelling
   * `Promise.race`, so if the external deadline were exactly equal to the
   * internal poll ceiling the two could fire together and the external one
   * could win — leaving the internal timeout + best-effort rollback terminate
   * un-run and (if the CLI then exits) a live cluster billing. The extra
   * interval guarantees the internal `waitForCluster*` timeout fires first and
   * the rollback path always runs.
   */
  getMinResourceTimeoutMs(): number {
    return this.maxWaitMs + this.pollIntervalMs;
  }

  // ─── CREATE ────────────────────────────────────────────────────────

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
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

  toJobFlowInstancesConfig(
    config: Record<string, unknown> | undefined
  ): JobFlowInstancesConfig | undefined {
    return toJobFlowInstancesConfig.call(this, config);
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
    deadline: number,
    mask: MaskerFn | undefined
  ): Promise<void> {
    return applyInstancesResizes.call(this, logicalId, clusterId, targets, deadline, mask);
  }

  // ─── UPDATE ────────────────────────────────────────────────────────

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

  // ─── DELETE ────────────────────────────────────────────────────────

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

  // ─── Lifecycle polling ─────────────────────────────────────────────

  describeForPoll(
    clusterId: string,
    transientState: { count: number },
    maxConsecutiveTransient = 5
  ): Promise<Cluster | undefined> {
    return describeForPoll.call(this, clusterId, transientState, maxConsecutiveTransient);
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

  // ─── Attributes ────────────────────────────────────────────────────

  buildAttributes(cluster: Cluster | undefined): Record<string, unknown> {
    return buildAttributes.call(this, cluster);
  }

  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return getAttribute.call(this, physicalId, _resourceType, attributeName);
  }

  // ─── IDENTITY (go-to-k/cdkd#4606) ──────────────────────────────────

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

  // ─── IMPORT ────────────────────────────────────────────────────────

  import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    return importImpl.call(this, input);
  }

  describeClusterOrUndefined(clusterId: string): Promise<Cluster | undefined> {
    return describeClusterOrUndefined.call(this, clusterId);
  }

  /** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return CLUSTER_READBACK_KEYS;
  }

  // ─── DRIFT (readCurrentState) ──────────────────────────────────────

  readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readCurrentState.call(this, physicalId, _logicalId, _resourceType, properties, context);
  }

  /**
   * go-to-k/cdkd#8554: each policy the template does not declare is at its
   * default (none), so drift compares one AWS holds although the observed
   * baseline lacks it, and `drift --revert` sends it absent, which `update()`
   * turns into `RemoveAutoTerminationPolicy` / `RemoveManagedScalingPolicy`.
   */
  getDriftAbsentMeansDefaultKeys(
    _resourceType: string,
    properties: Record<string, unknown>
  ): readonly string[] {
    return undeclaredPolicyKeys(properties);
  }

  /**
   * go-to-k/cdkd#8554: an undeclared policy is read on drift only
   * (`readsUndeclaredPolicies`), so an in-place update's capture carries the
   * one a drift baseline recorded (`drift --accept`) instead of dropping it.
   */
  getDriftOnlyReadKeys(
    _resourceType: string,
    properties: Record<string, unknown>
  ): readonly string[] {
    return undeclaredPolicyKeys(properties);
  }

  /** See `emr-cluster/read-state.ts` `readUnsettled` (go-to-k/cdkd#6854). */
  readUnsettled(
    physicalId: string,
    logicalId: string,
    resourceType: string,
    names: ReadonlySet<string>,
    recordedProperties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    return readUnsettled.call(this, physicalId, logicalId, resourceType, names, recordedProperties);
  }

  /**
   * go-to-k/cdkd#6854: a declared `AutoTerminationPolicy` /
   * `ManagedScalingPolicy` compared as its declared members only (see
   * {@link projectDeclaredDriftPair}). EMR fills no member, so every
   * undeclared member the readback holds (one added out of band) is compared.
   * A baseline captured before the readback emitted these keys, or by a read
   * whose `Get*Policy` failed, takes the declared value (what the deploy
   * sent); a readback whose `Get*Policy` failed takes the baseline's, so the
   * key is not compared on that read. An undeclared policy is compared
   * against unset (go-to-k/cdkd#8554, `withUndeclaredPoliciesAsUnset`).
   *
   * go-to-k/cdkd#8448 (`./emr-cluster/drift-pair.ts`): the baseline drops the
   * Kerberos members no read returns, takes the template's list order, and
   * takes the live size of a group or fleet a scaler of the cluster owns
   * (#7510's rule); the read drops the applications EMR installed by itself;
   * both fold neighbouring equal EBS volume configs. The baseline is then
   * completed from the read where it
   * lacks a member EMR fills, or (captured before the read returned them) a
   * group or fleet sub-spec, `Placement` or `KeepJobFlowAliveWhenNoSteps`
   * (`completeEmrDriftBaseline`); and a group auto-scaling rule's
   * `Action.Market`, which EMR keeps none of, is compared as sent (dropped,
   * go-to-k/cdkd#7912).
   *
   * go-to-k/cdkd#8510: a declared `Steps` / `BootstrapActions` is projected
   * the same way, the members EMR fills where the template omits them
   * dropped (`EMR_LIST_FILLED_DEFAULTS`); a baseline captured before the read
   * returned them takes the declared list, which is what `RunJobFlow` sent
   * (both are create-only).
   */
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
    // A removed policy reads as `{}`, and a list the read could not list is
    // left out, so a missing key is an unread one.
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

  /**
   * State property paths no read returns, skipped by the drift comparator.
   * A member the reads return is compared (go-to-k/cdkd#8433, #8448), a
   * create-only one included: a drifted one is reported, and its revert is
   * refused by `update()` as a replacement.
   */
  getDriftUnknownPaths(_resourceType: string, properties?: Record<string, unknown>): string[] {
    return [
      // go-to-k/cdkd#6854 / #8554: read (`Get*Policy`) and compared for a
      // record, declared or not; skipped only when no recorded properties are
      // passed (the type-level answer the unsettled-convergence check reads).
      ...(properties === undefined || Object.keys(properties).length === 0
        ? EMR_DECLARED_POLICY_KEYS
        : []),
      // No read returns these.
      'AdditionalInfo',
      'Instances.HadoopVersion',
      // Credentials: DescribeCluster returns the KDC password masked
      // (measured), and a credential is never read into a baseline; the
      // schema makes the join user write-only.
      ...KERBEROS_UNREAD_PATHS,
      // go-to-k/cdkd#8510: read (`ListSteps` / `ListBootstrapActions`) and
      // compared when the template declares them.
      // A declared `[]` declares none (no call, nothing compared).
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
