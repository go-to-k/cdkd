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

export function getDriftUnknownPaths(
  this: ECSProvider,
  resourceType: string,
  properties?: Record<string, unknown>
): string[] {
  if (resourceType === 'AWS::ECS::Service') {
    const typeLevel = properties === undefined || Object.keys(properties).length === 0;
    return [
      'ForceNewDeployment',
      ...undeclaredDriftKeys(typeLevel ? SERVICE_DECLARED_ONLY_KEYS : ['Role'], properties),
    ];
  }
  return [];
}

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

export function getDriftUnorderedPaths(resourceType: string): string[] {
  return resourceType === 'AWS::ECS::Service' ? ['GatewayConnectors.Filters.AccessTypes'] : [];
}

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
      // DescribeClusters omits `settings` / `configuration` unless requested in `include`.
      new DescribeClustersCommand({
        clusters: [physicalId],
        include: ['TAGS', 'SETTINGS', 'CONFIGURATIONS'],
      })
    )) as unknown as typeof resp;
  } catch (err) {
    if (isEcsErrorNamed(err, ['ClusterNotFoundException'])) return RESOURCE_NOT_FOUND;
    throw err;
  }
  const c = resp.clusters?.[0];
  if (!c || !c.clusterName) {
    return describeListedNothingGone(resp.failures) ? RESOURCE_NOT_FOUND : undefined;
  }
  // DescribeClusters still lists a deleted cluster as `INACTIVE` for a while.
  if (c.status === 'INACTIVE') return RESOURCE_NOT_FOUND;

  const result: Record<string, unknown> = { ClusterName: c.clusterName };
  result['CapacityProviders'] = c.capacityProviders ? [...c.capacityProviders] : [];
  result['DefaultCapacityProviderStrategy'] = camelToPascalCaseKeys(
    c.defaultCapacityProviderStrategy ?? []
  );
  if (c.configuration) result['Configuration'] = camelToPascalCaseKeys(c.configuration);
  result['ClusterSettings'] = (c.settings ?? []).map((s) => ({
    Name: s.name,
    Value: s.value,
  }));
  // A cluster with no default namespace returns none; an empty placeholder would be permanent
  // drift.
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
    // Trust cluster-not-found only when the id named a cluster: the default cluster's answer says
    // nothing about a service in a named one.
    if (
      isEcsErrorNamed(err, [
        'ClusterNotFoundException',
        'ServiceNotFoundException',
        'ServiceNotActiveException',
      ])
    ) {
      return cluster !== undefined ? RESOURCE_NOT_FOUND : undefined;
    }
    throw err;
  }
  const s = resp.services?.[0];
  if (!s || !s.serviceName) {
    return cluster !== undefined && describeListedNothingGone(resp.failures)
      ? RESOURCE_NOT_FOUND
      : undefined;
  }
  // A deleted service stays listed as `INACTIVE` for a while; a `DRAINING` one still exists.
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
  if (s.networkConfiguration) {
    result['NetworkConfiguration'] = camelToPascalCaseKeys(s.networkConfiguration);
  }
  // These read-back keys stay absent while unset and undeclared, so drift sees one set out of
  // band.
  const putList = (key: string, list: unknown[] | undefined): void => {
    if ((list?.length ?? 0) > 0 || declaresKey(properties, key)) {
      result[key] = camelToPascalCaseKeys(list ?? []);
    }
  };
  putList('LoadBalancers', s.loadBalancers);
  // ECS rejects `launchType` together with `capacityProviderStrategy`, even an empty one.
  if (s.capacityProviderStrategy && s.capacityProviderStrategy.length > 0) {
    result['CapacityProviderStrategy'] = camelToPascalCaseKeys(s.capacityProviderStrategy);
  } else if (!s.launchType && declaresKey(properties, 'CapacityProviderStrategy')) {
    result['CapacityProviderStrategy'] = [];
  }
  if (s.deploymentConfiguration) {
    result['DeploymentConfiguration'] = camelToPascalCaseKeys(
      s.deploymentConfiguration,
      DEPLOYMENT_CONFIG_PRESERVE_KEYS_CAMEL
    );
  }
  putList('PlacementConstraints', s.placementConstraints);
  // Fargate rejects even `[]` placement strategy. CFn says `PlacementStrategies`, the API
  // `placementStrategy`; emit both so either spelling compares.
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
    const strategy = camelToPascalCaseKeys(s.placementStrategy);
    result['PlacementStrategy'] = strategy;
    result['PlacementStrategies'] = strategy;
  }
  putList('ServiceRegistries', s.serviceRegistries);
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
  // DescribeServices omits `deploymentController` for the default ECS controller, so absent means
  // `ECS`.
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
  // AWS echoes this block only when registration sent it; do not default an omitted one.
  const tec = td.trustedExecutionConfiguration;
  if (tec) {
    const block: Record<string, unknown> = {};
    if (tec.isolationMode !== undefined) block['IsolationMode'] = tec.isolationMode;
    if (tec.attestationPolicy !== undefined) block['AttestationPolicy'] = tec.attestationPolicy;
    result['TrustedExecutionConfiguration'] = block;
  }
  result['ContainerDefinitions'] = this.containerDefinitionsToCfn(td.containerDefinitions);
  const tags = normalizeAwsTagsToCfn(resp.tags);
  result['Tags'] = tags;
  return result;
}

export function getDriftAbsentMeansDefaultKeys(
  resourceType: string,
  properties: Record<string, unknown>
): readonly string[] {
  return resourceType === 'AWS::ECS::Service' ? undeclaredRevisionKeys(properties) : [];
}

export const getDriftOnlyReadKeys = getDriftAbsentMeansDefaultKeys;

/**
 * A removed `GatewayConnectors` stays live (CloudFormation parity); keep it recorded so drift
 * `--revert` does not delete it.
 */
export function getDriftOnlyKeptOnRemovalKeys(resourceType: string): readonly string[] {
  return resourceType === 'AWS::ECS::Service' ? ['GatewayConnectors'] : [];
}
