import type { ECSProvider } from '../ecs-provider.js';
import {
  DescribeClustersCommand,
  DescribeTaskDefinitionCommand,
  DescribeServicesCommand,
  type Volume,
  type ContainerDefinition,
  type NetworkConfiguration,
  type LoadBalancer,
  type DeploymentConfiguration,
  type CapacityProviderStrategyItem,
  type PlacementConstraint,
  type PlacementStrategy,
  type ServiceRegistry,
  type ClusterConfiguration,
  type TaskDefinitionPlacementConstraint,
  type RuntimePlatform,
  type ProxyConfiguration,
  type DeploymentController,
  type Deployment,
  type ServiceCurrentRevisionSummary,
} from '@aws-sdk/client-ecs';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import { undeclaredDriftKeys } from '../../drift-declared-projection.js';
import {
  SERVICE_DECLARED_ONLY_KEYS,
  canonicalizeServiceDriftPair,
  declaresKey,
  deploymentConfigsToCfn,
  primaryDeploymentOf,
  readDeclaredRevisionConfigs,
  roleReadback,
  undeclaredRevisionKeys,
} from './service-readback.js';
import { camelToPascalCaseKeys } from '../agentcore-case-convert.js';
import type { ReadCurrentStateContext, ResourceNotFound } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import {
  DEPLOYMENT_CONFIG_PRESERVE_KEYS_CAMEL,
  describeListedNothingGone,
  isTaskDefinitionMissingError,
  isDeregisteredTaskDefinitionStatus,
  clusterNameFromServiceArn,
  isEcsErrorNamed,
} from './shared.js';

/**
 * State property paths `readCurrentState` does not read back from AWS — fed
 * into the drift comparator's `ignorePaths`:
 *   - `ForceNewDeployment`: a write-only rollout trigger, not persisted
 *     service state.
 *   - `Role` where the template does not declare it (go-to-k/cdkd#8510):
 *     `roleArn` holds the service-linked role for a template that sets none.
 *   - `Monitoring` / `GatewayConnectors` only for the type-level answer: a
 *     record's are read from the service revision (#8510, #8554).
 * `ServiceConnectConfiguration` / `VolumeConfigurations` /
 * `VpcLatticeConfigurations` are read from the PRIMARY deployment
 * (`./service-readback.ts`).
 */
export function getDriftUnknownPaths(
  this: ECSProvider,
  resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  if (resourceType === 'AWS::ECS::Service') {
    // go-to-k/cdkd#8554: an undeclared Monitoring / GatewayConnectors is read
    // on the drift path and compared against unset
    // (`getDriftAbsentMeansDefaultKeys`); skipped only for the type-level
    // answer (no recorded properties), as the unsettled-convergence check asks.
    const typeLevel = properties === undefined || Object.keys(properties).length === 0;
    return [
      'ForceNewDeployment',
      ...undeclaredDriftKeys(typeLevel ? SERVICE_DECLARED_ONLY_KEYS : ['Role'], properties),
    ];
  }
  return [];
}

/** go-to-k/cdkd#8510: the Service members drift compares on the template's declaration. */
export async function canonicalizeDriftPair(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties?: Record<string, unknown>
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  return resourceType === 'AWS::ECS::Service'
    ? canonicalizeServiceDriftPair(baseline, aws, properties)
    : { baseline, aws };
}

/** `UpdateService` gates a connector's `Filters.AccessTypes` as a set (go-to-k/cdkd#5634). */
export function getDriftUnorderedPaths(resourceType: string): string[] {
  return resourceType === 'AWS::ECS::Service' ? ['GatewayConnectors.Filters.AccessTypes'] : [];
}

/**
 * Read the AWS-current ECS resource configuration in CFn-property shape.
 *
 * Dispatches by resource type:
 *   - `AWS::ECS::Cluster` → `DescribeClusters`
 *   - `AWS::ECS::Service` → `DescribeServices`. Service physicalIds come in
 *     two forms — the service ARN (what `createService` stores) and the
 *     composite `<clusterArn>|<serviceName>` — and both are accepted (#1170).
 *   - `AWS::ECS::TaskDefinition` → `DescribeTaskDefinition`
 *
 * Each branch surfaces only the keys cdkd's `create()` accepts, mapping
 * the SDK's camelCase to CFn PascalCase. Tags are surfaced via
 * `DescribeClusters/Services(include=[TAGS])` for cluster / service, and
 * via `DescribeTaskDefinition(include=[TAGS])` for task definitions —
 * with CDK's `aws:*` auto-tags filtered out. Tag-result keys are omitted
 * when AWS reports no user tags.
 */
export async function readCurrentState(
  this: ECSProvider,
  physicalId: string,
  _logicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let read: Record<string, unknown> | ResourceNotFound | undefined;
  switch (resourceType) {
    case 'AWS::ECS::Cluster':
      read = await this.readCurrentStateCluster(physicalId);
      break;
    case 'AWS::ECS::Service':
      read = await this.readCurrentStateService(physicalId, properties, context);
      break;
    case 'AWS::ECS::TaskDefinition':
      read = await this.readCurrentStateTaskDefinition(physicalId);
      break;
    default:
      return undefined;
  }
  // go-to-k/cdkd#8545: `Tags` is a read-back key of all three types, so an
  // empty one is left out unless the template declares it: a capture lists
  // it unset and drift compares a tag added out of band.
  if (
    read !== undefined &&
    read !== RESOURCE_NOT_FOUND &&
    Array.isArray(read['Tags']) &&
    read['Tags'].length === 0 &&
    !declaresKey(properties, 'Tags')
  ) {
    delete read['Tags'];
  }
  return read;
}

export async function readCurrentStateCluster(
  this: ECSProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let resp: {
    clusters?: Array<{
      clusterName?: string;
      status?: string;
      capacityProviders?: string[];
      defaultCapacityProviderStrategy?: CapacityProviderStrategyItem[];
      configuration?: ClusterConfiguration;
      settings?: Array<{ name?: string; value?: string }>;
      serviceConnectDefaults?: { namespace?: string };
      tags?: Array<{ key?: string; value?: string }>;
    }>;
    failures?: Array<{ reason?: string }>;
  };
  try {
    resp = (await this.getClient().send(
      // AWS DescribeClusters omits `settings` / `configuration` from the
      // response unless they are explicitly requested via `include`. Without
      // SETTINGS / CONFIGURATIONS the readCurrentState round-trip silently
      // surfaces empty `ClusterSettings: []` even when the cluster has
      // containerInsights enabled — a console-side toggle then can't be
      // detected as drift because both the deploy-time observedProperties
      // baseline AND the drift-time AWS read would identically miss the
      // field. Discovered by the drift-revert integ test (PR #201).
      new DescribeClustersCommand({
        clusters: [physicalId],
        include: ['TAGS', 'SETTINGS', 'CONFIGURATIONS'],
      })
    )) as unknown as typeof resp;
  } catch (err) {
    if (isEcsErrorNamed(err, ['ClusterNotFoundException'])) return RESOURCE_NOT_FOUND;
    // go-to-k/cdkd#6759: any other failure throws, so `cdkd drift` reports
    // the cluster not compared WITH its cause instead of a bare "unknown".
    throw err;
  }
  const c = resp.clusters?.[0];
  if (!c || !c.clusterName) {
    // Nothing listed: only `MISSING` failures say the cluster is gone; any
    // other failure reason is a lookup that did not answer.
    return describeListedNothingGone(resp.failures) ? RESOURCE_NOT_FOUND : undefined;
  }
  // An `INACTIVE` cluster is a DELETED one that `DescribeClusters` still
  // lists for a while; reading it as present would make `cdkd drift`
  // compare a deleted cluster's properties. Same rule as `importCluster`
  // (go-to-k/cdkd#4272); every other status is a live cluster.
  if (c.status === 'INACTIVE') return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = { ClusterName: c.clusterName };
  result['CapacityProviders'] = c.capacityProviders ? [...c.capacityProviders] : [];
  // Reverse-map SDK camelCase -> CFn PascalCase so the drift baseline
  // (state `properties`, PascalCase) and this AWS-current read compare
  // apples-to-apples (issue #1167 — mirror of the #1165 SET-path fix).
  result['DefaultCapacityProviderStrategy'] = camelToPascalCaseKeys(
    c.defaultCapacityProviderStrategy ?? []
  );
  if (c.configuration) result['Configuration'] = camelToPascalCaseKeys(c.configuration);
  result['ClusterSettings'] = (c.settings ?? []).map((s) => ({
    Name: s.name,
    Value: s.value,
  }));
  // `ServiceConnectDefaults`: emit-when-present (NOT a default-when-absent
  // placeholder — a cluster that never set a default Service Connect
  // namespace returns no `serviceConnectDefaults` from `DescribeClusters`,
  // and emitting a phantom `{ Namespace: '' }` placeholder would force
  // guaranteed drift on every clean run for the typical case).
  if (c.serviceConnectDefaults?.namespace !== undefined) {
    result['ServiceConnectDefaults'] = { Namespace: c.serviceConnectDefaults.namespace };
  }
  const tags = normalizeAwsTagsToCfn(c.tags);
  result['Tags'] = tags;
  return result;
}

export async function readCurrentStateService(
  this: ECSProvider,
  physicalId: string,
  properties?: Record<string, unknown>,
  context?: ReadCurrentStateContext
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  // Service physicalId can be either the composite form `<clusterArn>|<serviceName>`
  // or the service ARN. `createService` stores the ARN (which has no `|`), so a
  // clusterArn|name split alone made `cdkd drift` report every cdkd-created
  // Service as drift-unknown (issue #1170). Accept BOTH: the composite form
  // still splits on `|`, while the ARN form derives the cluster from the ARN
  // (DescribeServices scopes to that cluster, falling back to the default
  // cluster when the legacy short-format ARN does not encode one).
  // `cluster` holds a cluster ARN (composite form) or a cluster name (derived
  // from the service ARN); DescribeServices accepts either, or the default
  // cluster when undefined.
  let cluster: string | undefined;
  let serviceName: string;
  const sep = physicalId.indexOf('|');
  if (sep >= 0) {
    cluster = physicalId.substring(0, sep);
    serviceName = physicalId.substring(sep + 1);
  } else {
    serviceName = physicalId;
    cluster = clusterNameFromServiceArn(physicalId);
  }

  let resp: {
    services?: Array<{
      serviceName?: string;
      status?: string;
      clusterArn?: string;
      taskDefinition?: string;
      desiredCount?: number;
      launchType?: string;
      platformVersion?: string;
      schedulingStrategy?: string;
      propagateTags?: string;
      enableECSManagedTags?: boolean;
      enableExecuteCommand?: boolean;
      healthCheckGracePeriodSeconds?: number;
      networkConfiguration?: NetworkConfiguration;
      loadBalancers?: LoadBalancer[];
      capacityProviderStrategy?: CapacityProviderStrategyItem[];
      deploymentConfiguration?: DeploymentConfiguration;
      placementConstraints?: PlacementConstraint[];
      placementStrategy?: PlacementStrategy[];
      serviceRegistries?: ServiceRegistry[];
      availabilityZoneRebalancing?: string;
      deploymentController?: DeploymentController;
      serviceArn?: string;
      roleArn?: string;
      deployments?: Deployment[];
      currentServiceRevisions?: ServiceCurrentRevisionSummary[];
      tags?: Array<{ key?: string; value?: string }>;
    }>;
    failures?: Array<{ reason?: string }>;
  };
  try {
    resp = (await this.getClient().send(
      new DescribeServicesCommand({
        cluster,
        services: [serviceName],
        include: ['TAGS'],
      })
    )) as unknown as typeof resp;
  } catch (err) {
    // A deleted cluster takes its services with it. Error NAMES only: the
    // message matches the delete path also uses prove nothing here. And only
    // for a cluster the id NAMED: with none, the call asked the DEFAULT
    // cluster, whose answer says nothing about a service in a named one.
    if (
      isEcsErrorNamed(err, [
        'ClusterNotFoundException',
        'ServiceNotFoundException',
        'ServiceNotActiveException',
      ])
    ) {
      return cluster !== undefined ? RESOURCE_NOT_FOUND : undefined;
    }
    // go-to-k/cdkd#6759: any other failure throws, so `cdkd drift` reports
    // the service not compared with its cause.
    throw err;
  }
  const s = resp.services?.[0];
  if (!s || !s.serviceName) {
    // Same default-cluster caveat as the catch above.
    return cluster !== undefined && describeListedNothingGone(resp.failures)
      ? RESOURCE_NOT_FOUND
      : undefined;
  }
  // `DescribeServices` keeps listing a DELETED service as `INACTIVE` for a
  // while (go-to-k/cdkd#4272, the cluster rule). `DRAINING` is a delete in
  // progress, but the service still exists, so it stays present.
  if (s.status === 'INACTIVE') return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (s.serviceName !== undefined) result['ServiceName'] = s.serviceName;
  if (s.clusterArn !== undefined) result['Cluster'] = s.clusterArn;
  if (s.taskDefinition !== undefined) result['TaskDefinition'] = s.taskDefinition;
  if (s.desiredCount !== undefined) result['DesiredCount'] = s.desiredCount;
  if (s.launchType !== undefined) result['LaunchType'] = s.launchType;
  if (s.platformVersion !== undefined) result['PlatformVersion'] = s.platformVersion;
  if (s.schedulingStrategy !== undefined) result['SchedulingStrategy'] = s.schedulingStrategy;
  if (s.propagateTags !== undefined) result['PropagateTags'] = s.propagateTags;
  if (s.enableECSManagedTags !== undefined) {
    result['EnableECSManagedTags'] = s.enableECSManagedTags;
  }
  if (s.enableExecuteCommand !== undefined) {
    result['EnableExecuteCommand'] = s.enableExecuteCommand;
  }
  if (s.healthCheckGracePeriodSeconds !== undefined) {
    result['HealthCheckGracePeriodSeconds'] = s.healthCheckGracePeriodSeconds;
  }
  // NetworkConfiguration / LoadBalancers are also converted on the SET path
  // (convertNetworkConfiguration / convertLoadBalancers); reverse-map them here
  // too so the read side is consistently PascalCase (issue #1167). Both are
  // pure first-letter flips (`awsvpcConfiguration.{subnets,securityGroups,
  // assignPublicIp}`, `{targetGroupArn,containerName,containerPort,
  // loadBalancerName,advancedConfiguration.{alternateTargetGroupArn,
  // productionListenerRule,testListenerRule,roleArn}}` — issue #1473).
  if (s.networkConfiguration) {
    result['NetworkConfiguration'] = camelToPascalCaseKeys(s.networkConfiguration);
  }
  // go-to-k/cdkd#8545: these three are read-back keys, so each is left out
  // while unset unless the template declares it (`[]` then): a capture lists
  // it unset and drift compares one set out of band.
  const putList = (key: string, list: unknown[] | undefined): void => {
    if ((list?.length ?? 0) > 0 || declaresKey(properties, key)) {
      result[key] = camelToPascalCaseKeys(list ?? []);
    }
  };
  putList('LoadBalancers', s.loadBalancers);
  // Class 1: LaunchType vs CapacityProviderStrategy are mutually exclusive
  // on the AWS API side. UpdateService rejects when both arrive together
  // (e.g. `launchType=FARGATE` + `capacityProviderStrategy=[]`). Skip the
  // empty placeholder when LaunchType is set so `cdkd drift --revert`
  // doesn't push a structurally-invalid input back to AWS. A non-empty
  // strategy still surfaces (drift detection on the strategy itself).
  // Reverse-map SDK camelCase -> CFn PascalCase (issue #1167 — mirror of the
  // #1165 SET-path fix) so a resource whose drift baseline falls back to the
  // template `properties` (PascalCase) does not phantom-drift on these nested
  // fields. `DeploymentConfiguration.LifecycleHooks[].HookDetails` is a
  // free-form document copied verbatim.
  if (s.capacityProviderStrategy && s.capacityProviderStrategy.length > 0) {
    result['CapacityProviderStrategy'] = camelToPascalCaseKeys(s.capacityProviderStrategy);
  } else if (!s.launchType && declaresKey(properties, 'CapacityProviderStrategy')) {
    // go-to-k/cdkd#8545: a read-back key, left out while empty and undeclared.
    result['CapacityProviderStrategy'] = [];
  }
  if (s.deploymentConfiguration) {
    result['DeploymentConfiguration'] = camelToPascalCaseKeys(
      s.deploymentConfiguration,
      DEPLOYMENT_CONFIG_PRESERVE_KEYS_CAMEL
    );
  }
  putList('PlacementConstraints', s.placementConstraints);
  // Class 1: PlacementStrategy is EC2-only. Emitting `[]` on a Fargate
  // service means `cdkd drift --revert` pushes `placementStrategy: []` to
  // UpdateService, which AWS rejects with "Placement strategies are not
  // valid for tasks using the Fargate launch type." Discriminator-gated
  // emit: only surface PlacementStrategy when LaunchType is EC2 (or
  // EXTERNAL) — Fargate services cannot legally have one, so the emit
  // would never detect a real console-side change anyway.
  // CFn schema spells this property `PlacementStrategies` (plural);
  // AWS API uses the singular `placementStrategy`. Emit BOTH names so
  // drift comparison works for state files written by either name —
  // pre-#613-fix templates that wrote the legacy `PlacementStrategy`
  // AND post-fix templates that use the CFn-canonical
  // `PlacementStrategies` both round-trip cleanly.
  // go-to-k/cdkd#8545: `PlacementStrategies` is a read-back key, so an empty
  // one is emitted only where the template declares either spelling.
  const declaresStrategy =
    declaresKey(properties, 'PlacementStrategies') || declaresKey(properties, 'PlacementStrategy');
  if (
    (s.launchType === 'EC2' || s.launchType === 'EXTERNAL') &&
    ((s.placementStrategy?.length ?? 0) > 0 || declaresStrategy)
  ) {
    const strategy = camelToPascalCaseKeys(s.placementStrategy ?? []);
    result['PlacementStrategy'] = strategy;
    result['PlacementStrategies'] = strategy;
  } else if (s.placementStrategy && s.placementStrategy.length > 0) {
    // Defensive: surface a non-empty strategy regardless of launch type
    // (so drift still flags an out-of-band attach if AWS ever permits it).
    const strategy = camelToPascalCaseKeys(s.placementStrategy);
    result['PlacementStrategy'] = strategy;
    result['PlacementStrategies'] = strategy;
  }
  putList('ServiceRegistries', s.serviceRegistries);
  // go-to-k/cdkd#8510: ServiceConnectConfiguration / VolumeConfigurations /
  // VpcLatticeConfigurations from the PRIMARY deployment (none: not read);
  // Monitoring / GatewayConnectors from its service revision, only when
  // declared; Role only when declared, in its spelling when `roleArn` names
  // the same role. `ForceNewDeployment` is a write-only trigger.
  const primary = primaryDeploymentOf(s.deployments);
  if (primary !== undefined) Object.assign(result, deploymentConfigsToCfn(primary, properties));
  Object.assign(
    result,
    await readDeclaredRevisionConfigs.call(
      this,
      s.serviceName,
      s.serviceArn ?? `${s.clusterArn ?? cluster ?? ''}/${s.serviceName}`,
      primary,
      s.currentServiceRevisions,
      properties,
      context
    )
  );
  const role = roleReadback(s.roleArn, properties?.['Role']);
  if (role !== undefined) result['Role'] = role;
  if (s.availabilityZoneRebalancing !== undefined) {
    result['AvailabilityZoneRebalancing'] = s.availabilityZoneRebalancing;
  }
  // DescribeServices omits `deploymentController` for services on the
  // default ECS controller (the SDK API doc: "If a service is using the ECS
  // deployment controller, the deploymentController ... parameters will not
  // be returned"), so an absent field MEANS the ECS controller — emit the
  // CFn shape either way so an explicit `DeploymentController: {Type: ECS}`
  // template does not phantom-drift. UNVERIFIED-LIVE: whether current
  // DescribeServices echoes the controller for ECS-controller services; the
  // fallback makes both behaviors correct.
  result['DeploymentController'] = { Type: s.deploymentController?.type ?? 'ECS' };
  const tags = normalizeAwsTagsToCfn(s.tags);
  result['Tags'] = tags;
  return result;
}

export async function readCurrentStateTaskDefinition(
  this: ECSProvider,
  physicalId: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let resp: {
    taskDefinition?: {
      family?: string;
      status?: string;
      cpu?: string;
      memory?: string;
      networkMode?: string;
      requiresCompatibilities?: string[];
      executionRoleArn?: string;
      taskRoleArn?: string;
      volumes?: Volume[];
      placementConstraints?: TaskDefinitionPlacementConstraint[];
      runtimePlatform?: RuntimePlatform;
      proxyConfiguration?: ProxyConfiguration;
      pidMode?: string;
      ipcMode?: string;
      ephemeralStorage?: { sizeInGiB?: number };
      enableFaultInjection?: boolean;
      trustedExecutionConfiguration?: { isolationMode?: string; attestationPolicy?: string };
      containerDefinitions?: ContainerDefinition[];
    };
    tags?: Array<{ key?: string; value?: string }>;
  };
  try {
    resp = (await this.getClient().send(
      new DescribeTaskDefinitionCommand({ taskDefinition: physicalId, include: ['TAGS'] })
    )) as unknown as typeof resp;
  } catch (err) {
    if (isTaskDefinitionMissingError(err)) return RESOURCE_NOT_FOUND;
    // go-to-k/cdkd#6759: any other failure throws, so `cdkd drift` reports
    // the task definition not compared with its cause.
    throw err;
  }
  const td = resp.taskDefinition;
  if (!td) return undefined;
  if (isDeregisteredTaskDefinitionStatus(td.status)) return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = {};
  if (td.family !== undefined) result['Family'] = td.family;
  if (td.cpu !== undefined) result['Cpu'] = td.cpu;
  if (td.memory !== undefined) result['Memory'] = td.memory;
  if (td.networkMode !== undefined) result['NetworkMode'] = td.networkMode;
  result['RequiresCompatibilities'] = td.requiresCompatibilities
    ? [...td.requiresCompatibilities]
    : [];
  if (td.executionRoleArn !== undefined) result['ExecutionRoleArn'] = td.executionRoleArn;
  if (td.taskRoleArn !== undefined) result['TaskRoleArn'] = td.taskRoleArn;
  result['Volumes'] = this.volumesToCfn(td.volumes);
  // Reverse-map SDK camelCase -> CFn PascalCase (issue #1167 — mirror of the
  // #1165 SET-path fix). `ProxyConfiguration` uses an explicit remap because
  // the SDK field `properties` maps back to CFn `ProxyConfigurationProperties`.
  result['PlacementConstraints'] = camelToPascalCaseKeys(td.placementConstraints ?? []);
  if (td.runtimePlatform) result['RuntimePlatform'] = camelToPascalCaseKeys(td.runtimePlatform);
  if (td.proxyConfiguration) {
    result['ProxyConfiguration'] = this.proxyConfigurationToCfn(td.proxyConfiguration);
  }
  if (td.pidMode !== undefined) result['PidMode'] = td.pidMode;
  if (td.ipcMode !== undefined) result['IpcMode'] = td.ipcMode;
  if (td.ephemeralStorage?.sizeInGiB !== undefined) {
    result['EphemeralStorage'] = { SizeInGiB: td.ephemeralStorage.sizeInGiB };
  }
  if (td.enableFaultInjection !== undefined) {
    result['EnableFaultInjection'] = td.enableFaultInjection;
  }
  // go-to-k/cdkd#6301: AWS echoes the block only when the registration sent
  // it (measured: an omitted one reads back absent, not as the `SHARED`
  // default), so an undeclared configuration emits no key. A sent
  // `attestationPolicy` is echoed verbatim (measured), though the CFn schema
  // marks it write-only.
  const tec = td.trustedExecutionConfiguration;
  if (tec) {
    const block: Record<string, unknown> = {};
    if (tec.isolationMode !== undefined) block['IsolationMode'] = tec.isolationMode;
    if (tec.attestationPolicy !== undefined) block['AttestationPolicy'] = tec.attestationPolicy;
    result['TrustedExecutionConfiguration'] = block;
  }
  // Reverse-map the container definitions from SDK camelCase to CFn
  // PascalCase (issue #1169). The previous raw `td.containerDefinitions`
  // surfaced camelCase, so the drift comparator (which compares this array
  // wholesale via deepEqual) phantom-drifted the whole block against the
  // PascalCase baseline.
  result['ContainerDefinitions'] = this.containerDefinitionsToCfn(td.containerDefinitions);
  const tags = normalizeAwsTagsToCfn(resp.tags);
  result['Tags'] = tags;
  return result;
}

/**
 * go-to-k/cdkd#8554: a Service's undeclared `Monitoring` / `GatewayConnectors`
 * is at its default (none), so drift compares one AWS holds although the
 * observed baseline lacks it, and `drift --revert` sends it absent:
 * `updateService` clears Monitoring with `{metricConfigurations: []}` and,
 * on a revert, GatewayConnectors with `[]`.
 */
export function getDriftAbsentMeansDefaultKeys(
  resourceType: string,
  properties: Record<string, unknown>
): readonly string[] {
  return resourceType === 'AWS::ECS::Service' ? undeclaredRevisionKeys(properties) : [];
}

/**
 * go-to-k/cdkd#8554: the same keys are read on the drift path only
 * (`readsUndeclaredRevision`), so an in-place update's capture carries the
 * value a drift baseline recorded (`drift --accept`) instead of dropping it
 * (`provisioning/drift-only-read-keys.ts`).
 */
export const getDriftOnlyReadKeys = getDriftAbsentMeansDefaultKeys;

/**
 * go-to-k/cdkd#8554: a template that drops a declared `GatewayConnectors`
 * leaves the live connector in place (`updateService`, CloudFormation parity,
 * #5634), so the capture keeps the recorded connector rather than drift
 * reporting it, and `--revert` deleting it. Monitoring's removal resets it.
 */
export function getDriftOnlyKeptOnRemovalKeys(resourceType: string): readonly string[] {
  return resourceType === 'AWS::ECS::Service' ? ['GatewayConnectors'] : [];
}
