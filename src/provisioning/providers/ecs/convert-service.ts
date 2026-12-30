import type { ECSProvider } from '../ecs-provider.js';
import type {
  NetworkConfiguration,
  LoadBalancer,
  AdvancedConfiguration,
  DeploymentConfiguration,
  DeploymentLifecycleHook,
  CapacityProviderStrategyItem,
  PlacementConstraint,
  PlacementStrategy,
  ServiceRegistry,
  LinuxParameters,
  ClusterConfiguration,
  TaskDefinitionPlacementConstraint,
  RuntimePlatform,
  ProxyConfiguration,
  AssignPublicIp,
  DeploymentController,
  ServiceConnectConfiguration,
  ServiceVolumeConfiguration,
  VpcLatticeConfiguration,
  GatewayConnector,
  MonitoringConfiguration,
  ThresholdConfiguration,
} from '@aws-sdk/client-ecs';
import { DeploymentStrategy, ThresholdType } from '@aws-sdk/client-ecs';
import { pascalToCamelCaseKeys } from '../agentcore-case-convert.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { clearOnUpdateRemoval } from '../../update-removal.js';
import { documentFromJsonString } from '../../json-document-member.js';
import {
  DEPLOYMENT_CONFIG_PRESERVE_KEYS,
  SERVICE_CONNECT_PRESERVE_KEYS,
  CIRCUIT_BREAKER_RESET_ON_HEALTHY_TASK_DEFAULT,
  CIRCUIT_BREAKER_THRESHOLD_CONFIGURATION_DEFAULT,
  PROGRESSIVE_BAKE_TIME_DEFAULT,
  ROLLING_BAKE_TIME_DEFAULT,
  isPlainCfnObject,
} from './shared.js';

export function convertLoadBalancers(
  this: ECSProvider,
  lbs?: Array<Record<string, unknown>>
): LoadBalancer[] | undefined {
  if (!lbs) return undefined;
  return lbs.map((lb) => ({
    targetGroupArn: lb['TargetGroupArn'] as string | undefined,
    containerName: lb['ContainerName'] as string | undefined,
    containerPort: lb['ContainerPort'] as number | undefined,
    loadBalancerName: lb['LoadBalancerName'] as string | undefined,
    advancedConfiguration: lb['AdvancedConfiguration']
      ? (pascalToCamelCaseKeys(lb['AdvancedConfiguration']) as AdvancedConfiguration)
      : undefined,
  }));
}

/**
 * Passing CFn PascalCase raw makes the SDK silently drop it; HookDetails is a free-form document
 * and keys must stay verbatim.
 */
export function convertDeploymentConfiguration(
  this: ECSProvider,
  config?: Record<string, unknown>
): DeploymentConfiguration | undefined {
  if (!config) return undefined;
  return pascalToCamelCaseKeys(
    config,
    DEPLOYMENT_CONFIG_PRESERVE_KEYS,
    documentFromJsonString
  ) as DeploymentConfiguration;
}

/**
 * On removal, reset only the breaker's ResetOnHealthyTask and ThresholdConfiguration, and only if
 * both sides declare the block; Alarms and the rollout members are reset separately.
 */
export function resolveDeploymentConfiguration(
  this: ECSProvider,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  replay?: RollbackBreakerRestore
): DeploymentConfiguration | undefined {
  const desired = this.convertDeploymentConfiguration(
    properties['DeploymentConfiguration'] as Record<string, unknown> | undefined
  );
  const desiredBreaker = desired?.deploymentCircuitBreaker;
  if (replay && desiredBreaker == null) {
    const restored = restoreRolledBackBreaker(desired ?? {}, previousProperties, replay);
    return desired === undefined && Object.keys(restored).length === 0 ? undefined : restored;
  }
  if (!desired || !isPlainCfnObject(desiredBreaker)) return desired;

  const previousDeploymentConfiguration = previousProperties['DeploymentConfiguration'];
  const previousBreaker = isPlainCfnObject(previousDeploymentConfiguration)
    ? previousDeploymentConfiguration['DeploymentCircuitBreaker']
    : undefined;
  if (!isPlainCfnObject(previousBreaker)) return desired;

  const resetOnHealthyTask = clearOnUpdateRemoval(
    desiredBreaker.resetOnHealthyTask,
    previousBreaker['ResetOnHealthyTask'] as boolean | undefined,
    CIRCUIT_BREAKER_RESET_ON_HEALTHY_TASK_DEFAULT
  );
  const thresholdConfiguration = clearOnUpdateRemoval(
    desiredBreaker.thresholdConfiguration,
    previousBreaker['ThresholdConfiguration'] as ThresholdConfiguration | undefined,
    // Fresh copy: the SDK input must never carry the shared module-level object.
    { ...CIRCUIT_BREAKER_THRESHOLD_CONFIGURATION_DEFAULT }
  );

  if (
    resetOnHealthyTask === desiredBreaker.resetOnHealthyTask &&
    thresholdConfiguration === desiredBreaker.thresholdConfiguration
  ) {
    return desired;
  }

  return {
    ...desired,
    deploymentCircuitBreaker: {
      ...desiredBreaker,
      ...(resetOnHealthyTask !== undefined ? { resetOnHealthyTask } : {}),
      ...(thresholdConfiguration !== undefined ? { thresholdConfiguration } : {}),
    },
  };
}

/**
 * UpdateService keeps live Alarms when omitted but CloudFormation detaches them, also when the whole
 * block goes. Skip for `drift --revert`, whose previous side is an AWS readback.
 */
export function resetRemovedDeploymentAlarms(
  input: DeploymentConfiguration | undefined,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  replay?: RollbackBreakerRestore
): DeploymentConfiguration | undefined {
  const desiredBlock = properties['DeploymentConfiguration'] ?? {};
  const previousBlock = previousProperties['DeploymentConfiguration'];
  if (
    !isPlainCfnObject(desiredBlock) ||
    desiredBlock['Alarms'] != null ||
    !isPlainCfnObject(previousBlock) ||
    !isPlainCfnObject(previousBlock['Alarms'])
  ) {
    return input;
  }
  if (!replay) return { ...input, alarms: { alarmNames: [], enable: false, rollback: false } };

  const observedBlock = replay.restoredObservedProperties?.['DeploymentConfiguration'];
  const observed = isPlainCfnObject(observedBlock) ? observedBlock['Alarms'] : undefined;
  if (
    !isPlainCfnObject(observed) ||
    !Array.isArray(observed['AlarmNames']) ||
    !observed['AlarmNames'].every((name) => typeof name === 'string') ||
    typeof observed['Enable'] !== 'boolean' ||
    typeof observed['Rollback'] !== 'boolean'
  ) {
    replay.log.warn(
      `ECS service ${replay.logicalId}: the restored template declares no DeploymentConfiguration.Alarms and cdkd recorded no usable pre-deploy reading of them, so the deployment alarms the failed deploy applied stay. Declare Alarms (CDK: deploymentAlarms) to set them.`
    );
    return input;
  }
  return {
    ...input,
    alarms: {
      alarmNames: [...(observed['AlarmNames'] as string[])],
      enable: observed['Enable'],
      rollback: observed['Rollback'],
    },
  };
}

/**
 * UpdateService keeps an omitted member that CloudFormation resets. A rollback prefers the
 * pre-deploy reading. Skip for `drift --revert`, whose previous side is an AWS readback.
 */
export function resetRemovedRolloutMembers(
  input: DeploymentConfiguration | undefined,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  replay?: RollbackBreakerRestore
): DeploymentConfiguration | undefined {
  const desiredBlock = properties['DeploymentConfiguration'] ?? {};
  const previousBlock = previousProperties['DeploymentConfiguration'] ?? {};
  if (!isPlainCfnObject(desiredBlock) || !isPlainCfnObject(previousBlock)) return input;
  const removed = (member: string): boolean =>
    previousBlock[member] != null && desiredBlock[member] == null;
  const observedBlock = replay?.restoredObservedProperties?.['DeploymentConfiguration'];
  const observed = isPlainCfnObject(observedBlock) ? observedBlock : {};

  const resets: DeploymentConfiguration = {};
  if (removed('Strategy')) {
    resets.strategy = STRATEGIES.has(observed['Strategy'])
      ? (observed['Strategy'] as DeploymentStrategy)
      : 'ROLLING';
  }
  // AWS moves an implied bake time with the strategy, but keeps one an earlier reset sent.
  const strategy = resets.strategy ?? desiredBlock['Strategy'] ?? 'ROLLING';
  const isRolling = (block: Record<string, unknown>): boolean =>
    (block['Strategy'] ?? 'ROLLING') === 'ROLLING';
  const kindMoved = isRolling(desiredBlock) !== isRolling(previousBlock);
  if (removed('BakeTimeInMinutes') || (kindMoved && desiredBlock['BakeTimeInMinutes'] == null)) {
    const reading = observed['BakeTimeInMinutes'];
    resets.bakeTimeInMinutes =
      typeof reading === 'number'
        ? reading
        : strategy === 'ROLLING'
          ? ROLLING_BAKE_TIME_DEFAULT
          : PROGRESSIVE_BAKE_TIME_DEFAULT;
  }
  if (removed('LifecycleHooks')) {
    const hooks = observed['LifecycleHooks'];
    const redacted = isRedactedRecordedValue(hooks);
    if (redacted) {
      replay?.log.warn(
        `ECS service ${replay.logicalId}: the lifecycle hooks cdkd recorded before the deploy hold a secret it does not store, so the rollback removed the service's hooks. Declare LifecycleHooks (CDK: lifecycleHooks) to set them.`
      );
    }
    resets.lifecycleHooks =
      Array.isArray(hooks) && !redacted
        ? (pascalToCamelCaseKeys(
            hooks,
            DEPLOYMENT_CONFIG_PRESERVE_KEYS,
            documentFromJsonString
          ) as DeploymentLifecycleHook[])
        : [];
  }
  return Object.keys(resets).length === 0 ? input : { ...input, ...resets };
}

const STRATEGIES: ReadonlySet<unknown> = new Set(Object.values(DeploymentStrategy));
const THRESHOLD_TYPES: ReadonlySet<unknown> = new Set(Object.values(ThresholdType));

export interface RollbackBreakerRestore {
  readonly restoredObservedProperties: Readonly<Record<string, unknown>> | undefined;
  readonly log: MaskedLogSinks;
  readonly logicalId: string;
}

/**
 * UpdateService keeps an omitted breaker (forward parity), but a CloudFormation rollback turns it
 * off, so the revert must send it explicitly.
 */
function restoreRolledBackBreaker(
  desired: DeploymentConfiguration,
  previousProperties: Record<string, unknown>,
  replay: RollbackBreakerRestore
): DeploymentConfiguration {
  const previousDeploymentConfiguration = previousProperties['DeploymentConfiguration'];
  const previousBreaker = isPlainCfnObject(previousDeploymentConfiguration)
    ? previousDeploymentConfiguration['DeploymentCircuitBreaker']
    : undefined;
  if (previousBreaker === undefined || previousBreaker === null) return desired;

  const observedDeploymentConfiguration =
    replay.restoredObservedProperties?.['DeploymentConfiguration'];
  const observed = isPlainCfnObject(observedDeploymentConfiguration)
    ? observedDeploymentConfiguration['DeploymentCircuitBreaker']
    : undefined;
  if (
    !isPlainCfnObject(observed) ||
    typeof observed['Enable'] !== 'boolean' ||
    typeof observed['Rollback'] !== 'boolean'
  ) {
    replay.log.warn(
      `ECS service ${replay.logicalId}: the restored template declares no DeploymentCircuitBreaker and cdkd recorded no usable pre-deploy reading of it, so the circuit breaker the failed deploy applied stays. Declare DeploymentCircuitBreaker (CDK: circuitBreaker) to set it.`
    );
    return desired;
  }

  const observedReset = observed['ResetOnHealthyTask'];
  const threshold = observed['ThresholdConfiguration'];
  const observedThreshold =
    isPlainCfnObject(threshold) &&
    THRESHOLD_TYPES.has(threshold['Type']) &&
    typeof threshold['Value'] === 'number'
      ? ({ type: threshold['Type'], value: threshold['Value'] } as ThresholdConfiguration)
      : undefined;
  const failedBreaker = isPlainCfnObject(previousBreaker) ? previousBreaker : {};
  const resetOnHealthyTask =
    typeof observedReset === 'boolean'
      ? observedReset
      : failedBreaker['ResetOnHealthyTask'] !== undefined
        ? CIRCUIT_BREAKER_RESET_ON_HEALTHY_TASK_DEFAULT
        : undefined;
  const thresholdConfiguration =
    observedThreshold ??
    (failedBreaker['ThresholdConfiguration'] !== undefined
      ? { ...CIRCUIT_BREAKER_THRESHOLD_CONFIGURATION_DEFAULT }
      : undefined);
  return {
    ...desired,
    deploymentCircuitBreaker: {
      enable: observed['Enable'],
      rollback: observed['Rollback'],
      ...(resetOnHealthyTask !== undefined ? { resetOnHealthyTask } : {}),
      ...(thresholdConfiguration ? { thresholdConfiguration } : {}),
    },
  };
}

export function convertCapacityProviderStrategy(
  this: ECSProvider,
  items?: Array<Record<string, unknown>>
): CapacityProviderStrategyItem[] | undefined {
  if (!items) return undefined;
  return pascalToCamelCaseKeys(items) as CapacityProviderStrategyItem[];
}

export function convertPlacementConstraints(
  this: ECSProvider,
  items?: Array<Record<string, unknown>>
): PlacementConstraint[] | undefined {
  if (!items) return undefined;
  return pascalToCamelCaseKeys(items) as PlacementConstraint[];
}

export function convertPlacementStrategies(
  this: ECSProvider,
  items?: Array<Record<string, unknown>>
): PlacementStrategy[] | undefined {
  if (!items) return undefined;
  return pascalToCamelCaseKeys(items) as PlacementStrategy[];
}

export function convertServiceRegistries(
  this: ECSProvider,
  items?: Array<Record<string, unknown>>
): ServiceRegistry[] | undefined {
  if (!items) return undefined;
  return pascalToCamelCaseKeys(items) as ServiceRegistry[];
}

export function convertDeploymentController(
  this: ECSProvider,
  config?: Record<string, unknown>
): DeploymentController | undefined {
  if (!config) return undefined;
  return pascalToCamelCaseKeys(config) as DeploymentController;
}

export function convertServiceConnectConfiguration(
  this: ECSProvider,
  config?: Record<string, unknown>
): ServiceConnectConfiguration | undefined {
  if (!config) return undefined;
  return pascalToCamelCaseKeys(
    config,
    SERVICE_CONNECT_PRESERVE_KEYS
  ) as ServiceConnectConfiguration;
}

export function convertServiceVolumeConfigurations(
  this: ECSProvider,
  items?: Array<Record<string, unknown>>
): ServiceVolumeConfiguration[] | undefined {
  if (!items) return undefined;
  return pascalToCamelCaseKeys(items) as ServiceVolumeConfiguration[];
}

export function convertVpcLatticeConfigurations(
  this: ECSProvider,
  items?: Array<Record<string, unknown>>
): VpcLatticeConfiguration[] | undefined {
  if (!items) return undefined;
  return pascalToCamelCaseKeys(items) as VpcLatticeConfiguration[];
}

export function convertGatewayConnectors(
  this: ECSProvider,
  items?: Array<Record<string, unknown>>
): GatewayConnector[] | undefined {
  if (!items) return undefined;
  return pascalToCamelCaseKeys(items) as GatewayConnector[];
}

export function convertMonitoringConfiguration(
  this: ECSProvider,
  config?: Record<string, unknown>
): MonitoringConfiguration | undefined {
  if (!config) return undefined;
  return pascalToCamelCaseKeys(config) as MonitoringConfiguration;
}

/** Malformed input must warn and skip, not throw: rollback replays update() with old state records. */
export function resolveForceNewDeployment(
  this: ECSProvider,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks
): boolean | undefined {
  const desired = properties['ForceNewDeployment'];
  if (desired == null) return undefined;
  if (typeof desired !== 'object' || Array.isArray(desired)) {
    log.warn(
      `AWS::ECS::Service ForceNewDeployment is not an object (got ${Array.isArray(desired) ? 'array' : typeof desired}); skipping the forced-rollout translation`
    );
    return undefined;
  }
  const block = desired as Record<string, unknown>;
  const enable = this.coerceBool(block['EnableForceNewDeployment']);
  const nonce = block['ForceNewDeploymentNonce'];
  const previous = previousProperties['ForceNewDeployment'];
  const previousNonce =
    previous != null && typeof previous === 'object' && !Array.isArray(previous)
      ? (previous as Record<string, unknown>)['ForceNewDeploymentNonce']
      : undefined;
  // Compare by value: a non-string nonce is a new object each deploy and would force a rollout
  // every update.
  const nonceChanged =
    nonce !== undefined && JSON.stringify(nonce) !== JSON.stringify(previousNonce);
  return enable === true || nonceChanged ? true : undefined;
}

export function convertRuntimePlatform(
  this: ECSProvider,
  config?: Record<string, unknown>
): RuntimePlatform | undefined {
  if (!config) return undefined;
  return pascalToCamelCaseKeys(config) as RuntimePlatform;
}

export function convertEphemeralStorage(
  this: ECSProvider,
  config?: Record<string, unknown>
): { sizeInGiB: number } | undefined {
  if (!config) return undefined;
  return pascalToCamelCaseKeys(config) as { sizeInGiB: number };
}

export function convertClusterConfiguration(
  this: ECSProvider,
  config?: Record<string, unknown>
): ClusterConfiguration | undefined {
  if (!config) return undefined;
  return pascalToCamelCaseKeys(config) as ClusterConfiguration;
}

/**
 * CFn `ProxyConfigurationProperties` maps to SDK `properties`, so the recursive case converter
 * cannot be used.
 */
export function convertProxyConfiguration(
  this: ECSProvider,
  config?: Record<string, unknown>
): ProxyConfiguration | undefined {
  if (!config) return undefined;
  return {
    type: config['Type'] as ProxyConfiguration['type'],
    containerName: config['ContainerName'] as string | undefined,
    properties: this.convertEnvironment(
      config['ProxyConfigurationProperties'] as Array<Record<string, unknown>> | undefined
    ),
  };
}

export function convertTaskDefinitionPlacementConstraints(
  this: ECSProvider,
  items?: Array<Record<string, unknown>>
): TaskDefinitionPlacementConstraint[] | undefined {
  if (!items) return undefined;
  return pascalToCamelCaseKeys(items) as TaskDefinitionPlacementConstraint[];
}

export function convertLinuxParameters(
  this: ECSProvider,
  config?: Record<string, unknown>
): LinuxParameters | undefined {
  if (!config) return undefined;
  return pascalToCamelCaseKeys(config) as LinuxParameters;
}

export function convertNetworkConfiguration(
  this: ECSProvider,
  config?: Record<string, unknown>
): NetworkConfiguration | undefined {
  if (!config) return undefined;

  const awsvpcConfig = config['AwsvpcConfiguration'] as Record<string, unknown> | undefined;
  if (!awsvpcConfig) return undefined;

  return {
    awsvpcConfiguration: {
      subnets: awsvpcConfig['Subnets'] as string[],
      securityGroups: awsvpcConfig['SecurityGroups'] as string[] | undefined,
      assignPublicIp: awsvpcConfig['AssignPublicIp'] as AssignPublicIp | undefined,
    },
  };
}

export function isClusterNotFoundException(this: ECSProvider, error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === 'ClusterNotFoundException' || error.message.includes('Cluster not found');
  }
  return false;
}

export function isNotFoundException(this: ECSProvider, error: unknown): boolean {
  if (error instanceof Error) {
    return (
      error.name === 'ClientException' ||
      error.name === 'InvalidParameterException' ||
      error.message.includes('not found') ||
      error.message.includes('does not exist')
    );
  }
  return false;
}

export function isServiceNotFoundException(this: ECSProvider, error: unknown): boolean {
  if (error instanceof Error) {
    return (
      error.name === 'ServiceNotFoundException' ||
      error.name === 'ServiceNotActiveException' ||
      error.message.includes('service not found') ||
      error.message.includes('Service not found')
    );
  }
  return false;
}

export function isServiceNotActiveException(this: ECSProvider, error: unknown): boolean {
  return error instanceof Error && error.name === 'ServiceNotActiveException';
}
