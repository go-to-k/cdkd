import { isDeepStrictEqual } from 'node:util';
import type { ECSProvider } from '../ecs-provider.js';
import { cdkdRemedy, deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  DescribeServicesCommand,
  UpdateServiceCommand,
  type PropagateTags,
  type AvailabilityZoneRebalancing,
  type ServiceConnectConfiguration,
  type ServiceVolumeConfiguration,
  type VpcLatticeConfiguration,
  type MonitoringConfiguration,
} from '@aws-sdk/client-ecs';
import { ecsServiceLaunchTypeSetOrChanged } from '../../../analyzer/replacement-rules.js';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { refuseMalformedDesiredTags } from '../../tag-list.js';
import { emptyServiceStructRefusal } from './empty-structs.js';
import { markRevertOwnedRefusal } from '../../revert-no-replace.js';
import type { ResourceUpdateResult } from '../../../types/resource.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import {
  immutablePropertyChange,
  warnImmutablesKeptOnRevert,
  type ImmutableProperty,
} from '../../immutable-property-guard.js';
import { withGuardReadRetry } from '../../../deployment/guard-read-retry.js';
import { clearOnUpdateRemoval } from '../../update-removal.js';
import { markKeptRemovalRead } from './service-readback.js';
import { readConfigString } from '../../config-shape.js';
import { unassumedRolesOf } from './unassumed-roles.js';
import { markLateRoleRefusal } from '../../../deployment/retryable-errors/late-role-refusal.js';
import { withKeptServiceRemovals, type ServiceRemovedReferents } from './service-removal-keep.js';
import { resetRemovedDeploymentAlarms, resetRemovedRolloutMembers } from './convert-service.js';
import { sameServiceRole } from './service-readback.js';
import {
  recordedServiceNames,
  requestedRolloutOf,
  controllerSkipsWait,
  gatewayConnectorsGateKey,
  capacityProviderStrategyChanged,
} from './shared.js';

export const ECS_SERVICE_IMMUTABLE_PROPERTIES: readonly ImmutableProperty[] = [
  { key: 'ServiceName' },
];

const ECS_SERVICE_ROLE: ImmutableProperty = { key: 'Role', same: sameServiceRole };

export async function updateService(
  this: ECSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  desiredFromAwsReadback: boolean,
  replayingState: boolean,
  restoredObservedProperties?: Readonly<Record<string, unknown>>,
  referents?: ServiceRemovedReferents,
  templateDeclares?: ReadonlySet<string>
): Promise<ResourceUpdateResult> {
  return warnImmutablesKeptOnRevert(
    ECS_SERVICE_IMMUTABLE_PROPERTIES,
    properties,
    previousProperties,
    { replayingState, desiredFromAwsReadback },
    { resourceType, logicalId, logger: log },
    () =>
      updateServiceInPlace.call(
        this,
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        log,
        desiredFromAwsReadback,
        replayingState,
        restoredObservedProperties,
        referents,
        templateDeclares
      )
  );
}

async function updateServiceInPlace(
  this: ECSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  desiredFromAwsReadback: boolean,
  replayingState: boolean,
  restoredObservedProperties?: Readonly<Record<string, unknown>>,
  referents?: ServiceRemovedReferents,
  templateDeclares?: ReadonlySet<string>
): Promise<ResourceUpdateResult> {
  log.debug(`Updating ECS service ${logicalId}: ${physicalId}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const emptyStructRefusal = emptyServiceStructRefusal(
    properties,
    replayingState || desiredFromAwsReadback
      ? (message) => log.warn(`ECS service ${logicalId}: ${message}`)
      : undefined
  );
  if (emptyStructRefusal !== undefined) {
    throw new ProvisioningError(
      `Cannot update ECS service ${logicalId}: ${emptyStructRefusal}`,
      resourceType,
      logicalId,
      physicalId
    );
  }
  const client = this.getClient();

  // A secret-derived ServiceName is recorded as `{{resolve:...}}` but arrives resolved; the name
  // in the physical id decides then.
  const newServiceName = properties['ServiceName'] as string | undefined;
  const oldServiceName = previousProperties['ServiceName'] as string | undefined;
  const serviceNameMove = immutablePropertyChange(
    ECS_SERVICE_IMMUTABLE_PROPERTIES[0]!,
    properties,
    previousProperties,
    { replayingState, desiredFromAwsReadback }
  );
  if (
    serviceNameMove !== undefined &&
    (serviceNameMove !== 'change' ||
      !(await unchangedBehindSecretReference({
        resourceType,
        key: 'ServiceName',
        desired: newServiceName,
        previous: oldServiceName,
        physicalName: recordedServiceNames(physicalId).service,
      })))
  ) {
    throw new ProvisioningError(
      `Cannot update ServiceName for ECS service ${logicalId} (immutable property, requires replacement)`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  // A deploy keeps a connector the template stops declaring, so an undeclared recorded one may not
  // be cdkd's: never revert it.
  if (
    desiredFromAwsReadback &&
    templateDeclares !== undefined &&
    !templateDeclares.has('GatewayConnectors') &&
    gatewayConnectorsGateKey(previousProperties['GatewayConnectors']) !==
      gatewayConnectorsGateKey(properties['GatewayConnectors'])
  ) {
    throw markRevertOwnedRefusal(
      new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `drift --revert does not change a service's GatewayConnectors the template does not declare (a deploy keeps a connector the template stops declaring, so the recorded value may not be what cdkd set), so nothing on this service was reverted, its other drift (such as Monitoring) included. Change the connector with aws ecs update-service --gateway-connectors ... and re-run ${cdkdRemedy('cdkd drift', '--revert')}, or run ${cdkdRemedy('cdkd drift', '--accept')} to record what AWS holds (it also accepts the service's other drift)`
      )
    );
  }

  // UpdateService has no role member: a drift revert to another role would send nothing yet record
  // it, so refuse before any call.
  if (
    desiredFromAwsReadback &&
    immutablePropertyChange(ECS_SERVICE_ROLE, properties, previousProperties, {
      desiredFromAwsReadback,
    }) !== undefined
  ) {
    throw markRevertOwnedRefusal(
      new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `UpdateService cannot change a service's Role (create-only), so drift --revert cannot restore it. Destroy + redeploy the stack to restore it, or run ${cdkdRemedy('cdkd drift', '--accept')} to keep the live value`
      )
    );
  }

  // A LaunchType add passes except on drift revert: a rollback restores the value a removal left
  // live, and nothing is sent.
  const previousLaunchType = previousProperties['LaunchType'];
  if (
    (previousLaunchType != null || desiredFromAwsReadback) &&
    ecsServiceLaunchTypeSetOrChanged(previousLaunchType, properties['LaunchType'])
  ) {
    const refusal = new ResourceUpdateNotSupportedError(
      resourceType,
      logicalId,
      desiredFromAwsReadback
        ? `UpdateService cannot change a service launch type, so drift --revert cannot restore it. Destroy + redeploy the stack to restore it, or run ${cdkdRemedy('cdkd drift', '--accept')} to keep the live value`
        : `UpdateService cannot change a service launch type; CloudFormation replaces the service. Re-deploy with ${deployReplaceCommand()}, or destroy + redeploy the stack`
    );
    throw desiredFromAwsReadback ? markRevertOwnedRefusal(refusal) : refusal;
  }

  // UpdateService rejects loadBalancers / serviceRegistries under CODE_DEPLOY and EXTERNAL
  // controllers; an absent controller means ECS.
  let deploymentControllerType: string;
  try {
    deploymentControllerType = readConfigString(
      properties['DeploymentController'],
      'Type',
      'ECS',
      'AWS::ECS::Service DeploymentController'
    );
  } catch (error) {
    throw this.wrapCaughtError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          text,
          resourceType,
          logicalId,
          physicalId,
          error instanceof Error ? error : undefined
        )
    );
  }
  const isEcsController = deploymentControllerType === 'ECS';
  // A CodeDeploy deployment moves these, and UpdateService accepts only their live value.
  const previousController = (
    previousProperties['DeploymentController'] as { Type?: unknown } | undefined
  )?.Type;
  // A replay may start from an update AWS refused, so only AWS knows which controller is live.
  const wasCodeDeploy =
    previousController === 'CODE_DEPLOY' ||
    (replayingState &&
      deploymentControllerType === 'CODE_DEPLOY' &&
      (await liveControllerIsCodeDeploy(
        client,
        properties['Cluster'] as string | undefined,
        physicalId
      )));
  const codeDeployOwns = (key: string, neverLanded: boolean): boolean =>
    deploymentControllerType === 'CODE_DEPLOY' &&
    !desiredFromAwsReadback &&
    ((neverLanded && wasCodeDeploy) ||
      isDeepStrictEqual(previousProperties[key] ?? null, properties[key] ?? null));

  // UpdateService clears on `[]` and keeps an omitted list; a template removal keeps both
  // attached, as CloudFormation does.
  const kept = withKeptServiceRemovals(
    properties,
    previousProperties,
    {
      replayingState,
      desiredFromAwsReadback,
      restoredObservedProperties,
      ecsController: isEcsController,
      ...referents,
    },
    logicalId,
    (message) => log.warn(message)
  );
  const loadBalancersChanged =
    JSON.stringify(previousProperties['LoadBalancers'] ?? null) !==
    JSON.stringify(kept['LoadBalancers'] ?? null);
  const serviceRegistriesChanged =
    JSON.stringify(previousProperties['ServiceRegistries'] ?? null) !==
    JSON.stringify(kept['ServiceRegistries'] ?? null);

  if (!isEcsController && (loadBalancersChanged || serviceRegistriesChanged)) {
    throw new ProvisioningError(
      `AWS::ECS::Service '${logicalId}' changes LoadBalancers/ServiceRegistries under the ` +
        `'${log.value(deploymentControllerType)}' deployment controller, which applies them via a new ` +
        `CodeDeploy deployment / task set rather than UpdateService. cdkd does not support ` +
        `updating these under a non-ECS controller; recreate the service or manage the ` +
        `blue/green deployment out-of-band.`,
      resourceType,
      logicalId,
      physicalId
    );
  }

  const loadBalancersInput =
    isEcsController && loadBalancersChanged
      ? (this.convertLoadBalancers(
          kept['LoadBalancers'] as Array<Record<string, unknown>> | undefined
        ) ?? [])
      : undefined;
  const serviceRegistriesInput =
    isEcsController && serviceRegistriesChanged
      ? (this.convertServiceRegistries(
          kept['ServiceRegistries'] as Array<Record<string, unknown>> | undefined
        ) ?? [])
      : undefined;

  // CloudFormation keeps the live value of most removed members, as UpdateService does for absent
  // ones: add no removal reset without verifying CloudFormation.
  // cfn-verdict: ecs-deployment-circuit-breaker-required (dated in scripts/cfn-verdicts.ts, #8006)
  //     cfn-verdict: ecs-deployment-circuit-breaker-required (dated in scripts/cfn-verdicts.ts, #8006)
  const capacityProviderStrategyInput = codeDeployOwns('CapacityProviderStrategy', false)
    ? undefined
    : this.convertCapacityProviderStrategy(
        properties['CapacityProviderStrategy'] as Array<Record<string, unknown>> | undefined
      );
  const placementConstraintsInput = this.convertPlacementConstraints(
    properties['PlacementConstraints'] as Array<Record<string, unknown>> | undefined
  );
  const placementStrategyInput = this.convertPlacementStrategies(
    (properties['PlacementStrategies'] ?? properties['PlacementStrategy']) as
      | Array<Record<string, unknown>>
      | undefined
  );
  const platformVersionInput = codeDeployOwns('PlatformVersion', replayingState)
    ? undefined
    : (properties['PlatformVersion'] as string | undefined);
  const taskDefinitionInput = codeDeployOwns('TaskDefinition', replayingState)
    ? undefined
    : (properties['TaskDefinition'] as string | undefined);
  const networkConfigurationInput = codeDeployOwns('NetworkConfiguration', replayingState)
    ? undefined
    : this.convertNetworkConfiguration(
        properties['NetworkConfiguration'] as Record<string, unknown> | undefined
      );
  const healthCheckGracePeriodSecondsInput = properties['HealthCheckGracePeriodSeconds'] as
    | number
    | undefined;
  const enableECSManagedTagsInput = properties['EnableECSManagedTags'] as boolean | undefined;
  const propagateTagsInput = properties['PropagateTags'] as PropagateTags | undefined;
  const enableExecuteCommandInput = properties['EnableExecuteCommand'] as boolean | undefined;

  // Change-gated: sending these triggers a new service deployment, even when unchanged.
  const availabilityZoneRebalancingChanged =
    JSON.stringify(previousProperties['AvailabilityZoneRebalancing'] ?? null) !==
    JSON.stringify(properties['AvailabilityZoneRebalancing'] ?? null);
  const availabilityZoneRebalancingInput =
    availabilityZoneRebalancingChanged && properties['AvailabilityZoneRebalancing'] !== undefined
      ? (properties['AvailabilityZoneRebalancing'] as AvailabilityZoneRebalancing)
      : undefined;

  const deploymentControllerChanged =
    JSON.stringify(previousProperties['DeploymentController'] ?? null) !==
    JSON.stringify(properties['DeploymentController'] ?? null);
  const deploymentControllerInput =
    deploymentControllerChanged && properties['DeploymentController'] != null
      ? this.convertDeploymentController(
          properties['DeploymentController'] as Record<string, unknown>
        )
      : undefined;

  const serviceConnectChanged =
    JSON.stringify(previousProperties['ServiceConnectConfiguration'] ?? null) !==
    JSON.stringify(properties['ServiceConnectConfiguration'] ?? null);
  const serviceConnectConfigurationInput = serviceConnectChanged
    ? clearOnUpdateRemoval(
        this.convertServiceConnectConfiguration(
          properties['ServiceConnectConfiguration'] as Record<string, unknown> | undefined
        ),
        previousProperties['ServiceConnectConfiguration'] as
          | ServiceConnectConfiguration
          | undefined,
        { enabled: false }
      )
    : undefined;

  const volumeConfigurationsChanged =
    JSON.stringify(previousProperties['VolumeConfigurations'] ?? null) !==
    JSON.stringify(properties['VolumeConfigurations'] ?? null);
  const volumeConfigurationsInput = volumeConfigurationsChanged
    ? clearOnUpdateRemoval(
        this.convertServiceVolumeConfigurations(
          properties['VolumeConfigurations'] as Array<Record<string, unknown>> | undefined
        ),
        previousProperties['VolumeConfigurations'] as ServiceVolumeConfiguration[] | undefined,
        []
      )
    : undefined;

  // ECS refuses `[]` while the task definition keeps a configured-at-launch volume, so refuse such
  // a revert before UpdateService.
  if (
    desiredFromAwsReadback &&
    Array.isArray(volumeConfigurationsInput) &&
    volumeConfigurationsInput.length === 0 &&
    JSON.stringify(properties['TaskDefinition'] ?? null) ===
      JSON.stringify(previousProperties['TaskDefinition'] ?? null)
  ) {
    throw markRevertOwnedRefusal(
      new ResourceUpdateNotSupportedError(
        resourceType,
        logicalId,
        `ECS refuses to clear a service's VolumeConfigurations while its task definition (unchanged by this revert) has a volume configured at launch, so drift --revert cannot remove it. Declare the volume configuration in the template and deploy, or run ${cdkdRemedy('cdkd drift', '--accept')} to keep the live value`
      )
    );
  }

  const vpcLatticeConfigurationsChanged =
    JSON.stringify(previousProperties['VpcLatticeConfigurations'] ?? null) !==
    JSON.stringify(properties['VpcLatticeConfigurations'] ?? null);
  const vpcLatticeConfigurationsInput = vpcLatticeConfigurationsChanged
    ? clearOnUpdateRemoval(
        this.convertVpcLatticeConfigurations(
          properties['VpcLatticeConfigurations'] as Array<Record<string, unknown>> | undefined
        ),
        previousProperties['VpcLatticeConfigurations'] as VpcLatticeConfiguration[] | undefined,
        []
      )
    : undefined;

  const monitoringChanged =
    JSON.stringify(previousProperties['Monitoring'] ?? null) !==
    JSON.stringify(properties['Monitoring'] ?? null);
  const monitoringInput = monitoringChanged
    ? clearOnUpdateRemoval(
        this.convertMonitoringConfiguration(
          properties['Monitoring'] as Record<string, unknown> | undefined
        ),
        previousProperties['Monitoring'] as MonitoringConfiguration | undefined,
        { metricConfigurations: [] }
      )
    : undefined;

  // Removing GatewayConnectors keeps the live connector, as CloudFormation does; only a declared
  // `[]` clears it.
  const gatewayConnectorsChanged =
    gatewayConnectorsGateKey(previousProperties['GatewayConnectors']) !==
    gatewayConnectorsGateKey(properties['GatewayConnectors']);
  const gatewayConnectorsInput = gatewayConnectorsChanged
    ? this.convertGatewayConnectors(
        properties['GatewayConnectors'] as Array<Record<string, unknown>> | undefined
      )
    : undefined;

  // ECS refuses a changed strategy without forceNewDeployment. If the previous side may not be
  // live, send unforced first to avoid a needless rollout.
  const previousStrategy = previousProperties['CapacityProviderStrategy'];
  const liveSideUncertain =
    !desiredFromAwsReadback &&
    (replayingState || (previousStrategy == null && previousLaunchType == null));
  // The forced resend applies even to a certain previous side: the live strategy can have changed
  // out of band.
  const strategyForceOnRefusal = properties['CapacityProviderStrategy'] != null;
  // UpdateService cannot restore a launch type. The failed update may never have reached ECS, so
  // read the live service; warn, never fail.
  if (
    replayingState &&
    properties['LaunchType'] != null &&
    previousLaunchType == null &&
    Array.isArray(previousStrategy) &&
    previousStrategy.length > 0
  ) {
    const live = await readLiveLaunchType(
      client,
      properties['Cluster'] as string | undefined,
      physicalId
    );
    if (live.known === false) {
      log.warn(
        `ECS service ${logicalId}: the rolled-back deploy may have moved it from launch type ` +
          `${log.value(properties['LaunchType'])} to a capacity provider strategy, and the ` +
          'service could not be read to tell. UpdateService cannot set a launch type, so if ' +
          '`aws ecs describe-services` shows no launchType, destroy + redeploy the stack to ' +
          'restore it.'
      );
    } else if (live.launchType == null) {
      log.warn(
        `ECS service ${logicalId}: the rolled-back deploy moved it from launch type ` +
          `${log.value(properties['LaunchType'])} to a capacity provider strategy, and ` +
          'UpdateService cannot set a launch type, so the service keeps the strategy. Destroy + ' +
          'redeploy the stack to restore the launch type.'
      );
    }
  }
  const forceNewDeploymentInput =
    this.resolveForceNewDeployment(properties, previousProperties, log) ??
    (!liveSideUncertain &&
    capacityProviderStrategyChanged(properties['CapacityProviderStrategy'], previousStrategy)
      ? true
      : undefined);

  const replay = replayingState ? { restoredObservedProperties, log, logicalId } : undefined;
  const resolvedDeploymentConfiguration = this.resolveDeploymentConfiguration(
    properties,
    previousProperties,
    replay
  );
  const alarmsReset = desiredFromAwsReadback
    ? resolvedDeploymentConfiguration
    : resetRemovedDeploymentAlarms(
        resolvedDeploymentConfiguration,
        properties,
        previousProperties,
        replay
      );
  // Only the ECS controller takes the rollout members.
  const deploymentConfigurationInput =
    desiredFromAwsReadback || !isEcsController
      ? alarmsReset
      : resetRemovedRolloutMembers(alarmsReset, properties, previousProperties, replay);

  try {
    const sendUpdate = (forceNewDeployment: boolean | undefined) =>
      client.send(
        new UpdateServiceCommand({
          cluster: properties['Cluster'] as string | undefined,
          service: physicalId,
          taskDefinition: taskDefinitionInput,
          desiredCount: properties['DesiredCount'] as number | undefined,
          networkConfiguration: networkConfigurationInput,
          capacityProviderStrategy: capacityProviderStrategyInput,
          deploymentConfiguration: deploymentConfigurationInput,
          placementConstraints: placementConstraintsInput,
          placementStrategy: placementStrategyInput,
          platformVersion: platformVersionInput,
          healthCheckGracePeriodSeconds: healthCheckGracePeriodSecondsInput,
          enableECSManagedTags: enableECSManagedTagsInput,
          propagateTags: propagateTagsInput,
          enableExecuteCommand: enableExecuteCommandInput,
          loadBalancers: loadBalancersInput,
          serviceRegistries: serviceRegistriesInput,
          availabilityZoneRebalancing: availabilityZoneRebalancingInput,
          deploymentController: deploymentControllerInput,
          serviceConnectConfiguration: serviceConnectConfigurationInput,
          volumeConfigurations: volumeConfigurationsInput,
          vpcLatticeConfigurations: vpcLatticeConfigurationsInput,
          monitoring: monitoringInput,
          gatewayConnectors: gatewayConnectorsInput,
          forceNewDeployment,
        })
      );
    const rollOutAgain =
      this.servicesToRollOutAgain.delete(physicalId) && !replayingState && !desiredFromAwsReadback;
    const deploymentsBefore = rollOutAgain
      ? await deploymentIdsOf(client, properties['Cluster'] as string | undefined, physicalId)
      : undefined;
    let response;
    try {
      response = await sendUpdate(forceNewDeploymentInput);
    } catch (error) {
      if (
        !strategyForceOnRefusal ||
        forceNewDeploymentInput === true ||
        !isForceNewDeploymentRefusal(error)
      ) {
        throw error;
      }
      log.debug(
        `ECS service ${logicalId}: the capacity provider strategy differs from the live one; resending with forceNewDeployment`
      );
      response = await sendUpdate(true);
    }
    // ECS starts no deployment for what the failed attempt already left on the service.
    if (deploymentsBefore !== undefined && forceNewDeploymentInput !== true) {
      const started = requestedRolloutOf(response.service)?.deploymentId;
      if (started !== undefined && deploymentsBefore.has(started))
        response = await sendUpdate(true);
    }
    const acceptedAtMs = Date.now();

    const service = response.service;
    if (
      !desiredFromAwsReadback &&
      !replayingState &&
      service?.serviceArn !== undefined &&
      previousProperties['GatewayConnectors'] != null &&
      properties['GatewayConnectors'] == null
    ) {
      markKeptRemovalRead(service.serviceArn);
    }

    if (service?.serviceArn) {
      await this.applyTagDiff(
        service.serviceArn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags'],
        log
      );
    }

    const requested = requestedRolloutOf(service);
    try {
      await this.settleService(
        logicalId,
        service?.serviceName ?? physicalId,
        properties['Cluster'] as string | undefined,
        log,
        requested,
        desiredFromAwsReadback
          ? 'a drift revert does not wait for it'
          : controllerSkipsWait(properties)
      );
    } catch (waitError) {
      // A rollback revert only warns: AWS accepted the write, and failing on steady state would
      // leave the stack un-rollbackable.
      if (replayingState) {
        log.warn(
          `${this.wrapSteadyStateError(logicalId, waitError, properties['Cluster'], log, false).message} The rollback update was applied; continuing.`
        );
      } else {
        const unassumed = await unassumedRolesOf.call(
          this,
          waitError,
          requested,
          properties['Cluster'] as string | undefined,
          physicalId,
          log
        );
        if (unassumed.length > 0 && waitError instanceof Error) {
          markLateRoleRefusal(waitError, { roles: unassumed, acceptedAtMs, resendable: true });
          this.servicesToRollOutAgain.add(physicalId);
        }
        throw this.wrapSteadyStateError(
          logicalId,
          waitError,
          properties['Cluster'],
          log,
          true,
          unassumed
        );
      }
    }

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        ServiceArn: service?.serviceArn || physicalId,
        Name: service?.serviceName,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update ECS service ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

function isForceNewDeploymentRefusal(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'InvalidParameterException' &&
    error.message.includes('must force a new deployment')
  );
}

/** An unreadable service counts as unchanged: the caller compares the answer with these. */
async function deploymentIdsOf(
  client: ReturnType<ECSProvider['getClient']>,
  cluster: string | undefined,
  service: string
): Promise<{ has(id: string): boolean }> {
  try {
    const response = await client.send(
      new DescribeServicesCommand({ cluster, services: [service] })
    );
    const deployments = response.services?.[0]?.deployments;
    if (deployments !== undefined) return new Set(deployments.map((d) => d.id ?? ''));
  } catch {
    // fall through
  }
  return { has: () => true };
}

async function liveControllerIsCodeDeploy(
  client: ReturnType<ECSProvider['getClient']>,
  cluster: string | undefined,
  service: string
): Promise<boolean> {
  try {
    const response = await withGuardReadRetry(
      () => client.send(new DescribeServicesCommand({ cluster, services: [service] })),
      service
    );
    return response.services?.[0]?.deploymentController?.type === 'CODE_DEPLOY';
  } catch {
    return false;
  }
}

async function readLiveLaunchType(
  client: ReturnType<ECSProvider['getClient']>,
  cluster: string | undefined,
  service: string
): Promise<{ known: true; launchType: string | undefined } | { known: false }> {
  try {
    const response = await client.send(
      new DescribeServicesCommand({ cluster, services: [service] })
    );
    const found = response.services?.[0];
    return found ? { known: true, launchType: found.launchType } : { known: false };
  } catch {
    return { known: false };
  }
}
