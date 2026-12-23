import type { ECSProvider } from '../ecs-provider.js';
import {
  ECSClient,
  CreateServiceCommand,
  DeleteServiceCommand,
  DescribeServicesCommand,
  waitUntilServicesStable,
  type Deployment,
  type LaunchType,
  type SchedulingStrategy,
  type PropagateTags,
  type AvailabilityZoneRebalancing,
} from '@aws-sdk/client-ecs';
import { describeAwsFailure, verbosePointerTail } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../../created-resource-sink.js';
import { markRedactedCause } from '../../../deployment/retryable-errors.js';
import { generatedNameFor } from '../../resource-name.js';
import { isPlainImportValue, VALUE_NOT_SHOWN } from '../../import-helpers.js';
import { logicalIdShown } from '../../composite-id.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { commandHole } from '../../../utils/pasteable-command.js';
import { resolvedResourceTimeoutMs } from '../../resource-timeout-registry.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import {
  hasErrorName,
  nameHeldBefore,
  skippedCleanupText,
  type NameHeldBefore,
} from '../create-ownership.js';
import { settleAmbiguousCreateService } from './service-create-ambiguous.js';
import { emptyServiceStructRefusal } from './empty-structs.js';
import {
  convertTags,
  settleRolloutDelays,
  type RequestedRollout,
  requestedRolloutOf,
  failedRequestedDeployment,
  describeRollout,
  EcsCircuitBreakerVerdict,
  EcsUnsteadyRolloutError,
  ROLLOUT_GRACE_MS,
  isShortOfTasks,
  wrapBreakerFailedError,
  controllerSkipsWait,
  rolloutSupersededBy,
} from './shared.js';
import {
  abortableSleep,
  deferReadiness,
  throwIfReadinessAborted,
} from '../../deferred-readiness.js';
import {
  continueAfterDeadline,
  deadlineWaiterConfig,
  rethrowIfDeadlineStopped,
} from '../../../deployment/resource-deadline.js';

/**
 * Create only: CloudFormation defaults DesiredCount to 1; ECS requires it for REPLICA and takes
 * none for DAEMON.
 */
export function createDesiredCount(properties: Record<string, unknown>): number | undefined {
  const declared = properties['DesiredCount'];
  if (declared !== undefined && declared !== null) return declared as number;
  return properties['SchedulingStrategy'] === 'DAEMON' ? undefined : 1;
}

/** Must make no AWS call: replacement runs it before deleting the old service. */
export function serviceCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext,
  log?: MaskedLogSinks
): { desiredTags: CfnTagEntry[] } {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  // cfn-verdict: ecs-service-empty-struct (dated in scripts/cfn-verdicts.ts, #8006)
  const refusal = emptyServiceStructRefusal(
    properties,
    context?.replayingState === true
      ? (message) => log?.warn(`ECS service ${logicalId}: ${message}`)
      : undefined
  );
  if (refusal !== undefined) {
    throw new ProvisioningError(
      `Cannot create ECS service ${logicalId}: ${refusal}`,
      resourceType,
      logicalId
    );
  }
  return { desiredTags };
}

export async function createService(
  this: ECSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks,
  replayingState: boolean
): Promise<ResourceCreateResult> {
  log.debug(`Creating ECS service ${logicalId}`);
  const { desiredTags } = serviceCreatePreflight(
    logicalId,
    resourceType,
    properties,
    replayingState ? { replayingState } : undefined,
    log
  );
  const client = this.getClient();

  const serviceName =
    (properties['ServiceName'] as string | undefined) ||
    generatedNameFor('AWS::ECS::Service', logicalId);
  let survivorArn: string | undefined;

  try {
    // CreateService with identical parameters returns an existing ACTIVE service, which cleanup
    // must not delete.
    const skipReason = controllerSkipsWait(properties);
    const heldBeforeMeasured =
      process.env['CDKD_NO_WAIT'] !== 'true' && skipReason === undefined && !replayingState;
    const heldBefore: NameHeldBefore = heldBeforeMeasured
      ? await nameHeldBefore(
          () => this.serviceNameHeld(properties['Cluster'] as string | undefined, serviceName),
          (error) => hasErrorName(error, ['ClusterNotFoundException'])
        )
      : 'free';

    const sendCreate = async (command: CreateServiceCommand) => {
      const attemptStartMs = Date.now();
      try {
        return await client.send(command);
      } catch (createError) {
        survivorArn = await settleAmbiguousCreateService.call(
          this,
          {
            logicalId,
            cluster: properties['Cluster'] as string | undefined,
            serviceName,
            createError,
            attemptStartMs,
            heldBefore,
            heldBeforeMeasured,
          },
          log
        );
        if (survivorArn !== undefined) {
          reportCreatedResource(logicalId, resourceType, survivorArn);
        }
        throw createError;
      }
    };
    const response = await sendCreate(
      new CreateServiceCommand({
        cluster: properties['Cluster'] as string | undefined,
        serviceName,
        taskDefinition: properties['TaskDefinition'] as string | undefined,
        desiredCount: createDesiredCount(properties),
        launchType: properties['LaunchType'] as LaunchType | undefined,
        networkConfiguration: this.convertNetworkConfiguration(
          properties['NetworkConfiguration'] as Record<string, unknown> | undefined
        ),
        loadBalancers: this.convertLoadBalancers(
          properties['LoadBalancers'] as Array<Record<string, unknown>> | undefined
        ),
        capacityProviderStrategy: this.convertCapacityProviderStrategy(
          properties['CapacityProviderStrategy'] as Array<Record<string, unknown>> | undefined
        ),
        deploymentConfiguration: this.convertDeploymentConfiguration(
          properties['DeploymentConfiguration'] as Record<string, unknown> | undefined
        ),
        placementConstraints: this.convertPlacementConstraints(
          properties['PlacementConstraints'] as Array<Record<string, unknown>> | undefined
        ),
        placementStrategy: this.convertPlacementStrategies(
          (properties['PlacementStrategies'] ?? properties['PlacementStrategy']) as
            | Array<Record<string, unknown>>
            | undefined
        ),
        platformVersion: properties['PlatformVersion'] as string | undefined,
        healthCheckGracePeriodSeconds: properties['HealthCheckGracePeriodSeconds'] as
          | number
          | undefined,
        schedulingStrategy: properties['SchedulingStrategy'] as SchedulingStrategy | undefined,
        enableECSManagedTags: properties['EnableECSManagedTags'] as boolean | undefined,
        propagateTags: properties['PropagateTags'] as PropagateTags | undefined,
        enableExecuteCommand: properties['EnableExecuteCommand'] as boolean | undefined,
        serviceRegistries: this.convertServiceRegistries(
          properties['ServiceRegistries'] as Array<Record<string, unknown>> | undefined
        ),
        tags: convertTags(desiredTags),
        availabilityZoneRebalancing: properties['AvailabilityZoneRebalancing'] as
          | AvailabilityZoneRebalancing
          | undefined,
        deploymentController: this.convertDeploymentController(
          properties['DeploymentController'] as Record<string, unknown> | undefined
        ),
        role: properties['Role'] as string | undefined,
        serviceConnectConfiguration: this.convertServiceConnectConfiguration(
          properties['ServiceConnectConfiguration'] as Record<string, unknown> | undefined
        ),
        volumeConfigurations: this.convertServiceVolumeConfigurations(
          properties['VolumeConfigurations'] as Array<Record<string, unknown>> | undefined
        ),
        vpcLatticeConfigurations: this.convertVpcLatticeConfigurations(
          properties['VpcLatticeConfigurations'] as Array<Record<string, unknown>> | undefined
        ),
        monitoring: this.convertMonitoringConfiguration(
          properties['Monitoring'] as Record<string, unknown> | undefined
        ),
        gatewayConnectors: this.convertGatewayConnectors(
          properties['GatewayConnectors'] as Array<Record<string, unknown>> | undefined
        ),
      })
    );

    const service = response.service;
    if (!service || !service.serviceArn) {
      throw new Error('CreateService did not return service ARN');
    }

    log.debug(`Successfully created ECS service ${logicalId}: ${service.serviceArn}`);
    if (heldBefore === 'free') {
      reportCreatedResource(logicalId, resourceType, service.serviceArn);
    }

    // Delete only on create: on update this would destroy a running, recorded service.
    try {
      await this.settleService(
        logicalId,
        service.serviceName ?? service.serviceArn,
        properties['Cluster'] as string | undefined,
        log,
        requestedRolloutOf(service),
        skipReason
      );
    } catch (waitError) {
      if (replayingState) {
        log.warn(
          `${this.wrapSteadyStateError(logicalId, waitError, properties['Cluster'], log, false).message} Continuing the rollback: the restored service stays recorded.`
        );
        return {
          physicalId: service.serviceArn,
          attributes: {
            ServiceArn: service.serviceArn,
            Name: service.serviceName,
          },
        };
      }
      const aws = pasteableAwsCommand(log.mask);
      // Keep the truthiness test: dropping --cluster for a non-string cluster would target the
      // default cluster.
      const cleanupCluster = properties['Cluster'] as string | undefined;
      const clusterArg = cleanupCluster ? aws` --cluster ${cleanupCluster}` : aws``;
      const listStopped = aws`aws ecs list-tasks${clusterArg} --desired-status STOPPED`;
      const deleteCommand = aws`aws ecs delete-service${clusterArg} --service ${service.serviceArn} --force`;
      if (heldBefore !== 'free') {
        log.warn(
          skippedCleanupText(
            heldBefore,
            `ECS service ${logicalIdShown(logicalId)} ${isPlainImportValue(service.serviceArn) ? `(${service.serviceArn})` : VALUE_NOT_SHOWN}`,
            deleteCommand.render()
          )
        );
      } else {
        try {
          const serviceArnNow = service.serviceArn;
          await continueAfterDeadline(async () => {
            await client.send(
              new DeleteServiceCommand({
                cluster: properties['Cluster'] as string | undefined,
                service: serviceArnNow,
                force: true,
              })
            );
            retractCreatedResource(logicalId, resourceType, serviceArnNow);
            log.warn(
              `Deleted partially-created ECS service ${logicalId} (${serviceArnNow}) after the steady-state wait failed, so the next deploy's CreateService does not collide on the name. Its stopped tasks remain inspectable for about an hour: ${listStopped.render()}`
            );
          });
        } catch (cleanupError) {
          survivorArn = service.serviceArn;
          const cleanupFailure = describeAwsFailure(cleanupError);
          const cleanupHead = `Failed to clean up partially-created ECS service ${logicalIdShown(logicalId)} ${isPlainImportValue(service.serviceArn) ? `(${service.serviceArn})` : VALUE_NOT_SHOWN}: `;
          if (cleanupFailure.redacted) log.debug(`${cleanupHead}${cleanupFailure.detail}`);
          log.warn(
            `${cleanupHead}${cleanupFailure.redacted ? `${cleanupFailure.summary} ` : `${cleanupFailure.detail}. `}Manual deletion may be required before the next deploy: ${deleteCommand.render()}`
          );
        }
      }
      throw this.wrapSteadyStateError(logicalId, waitError, properties['Cluster'], log);
    }

    return {
      physicalId: service.serviceArn,
      attributes: {
        ServiceArn: service.serviceArn,
        Name: service.serviceName,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(log.mask, error, (text) => {
      const wrapped = new ProvisioningError(
        `Failed to create ECS service ${logicalIdShown(logicalId)}: ${text}`,
        resourceType,
        logicalId,
        serviceName,
        cause
      );
      if (survivorArn !== undefined) {
        markCreatedBeforeFailure(wrapped, logicalId, resourceType, survivorArn);
      }
      return wrapped;
    });
  }
}

export async function serviceNameHeld(
  this: ECSProvider,
  cluster: string | undefined,
  serviceName: string
): Promise<boolean> {
  const response = await this.getClient().send(
    new DescribeServicesCommand({ cluster, services: [serviceName] })
  );
  const services = response.services ?? [];
  const failures = response.failures ?? [];
  if (services.length === 0 && failures.length === 1 && failures[0]?.reason === 'MISSING') {
    return false;
  }
  if (failures.length > 0 || services.length !== 1) {
    throw new Error('DescribeServices gave no readable answer for the service name');
  }
  return services[0]!.status !== 'INACTIVE';
}

/**
 * The waiter's message is JSON of every response, ARNs included; keep it out of the thrown and
 * persisted message.
 */
export function wrapWaiterResultError(
  this: ECSProvider,
  error: unknown,
  logicalId: string,
  log: MaskedLogSinks
): unknown {
  if (!(error instanceof Error)) return error;
  let state: unknown;
  try {
    state = (JSON.parse(error.message) as { state?: unknown } | null)?.state;
  } catch {
    return error;
  }
  if (typeof state !== 'string' || !/^[A-Z]+$/.test(state)) return error;
  log.debug(`ECS service ${logicalId} ServicesStable waiter result: ${error.message}`);
  const reduced = new Error(
    `the ServicesStable waiter ended in state ${state}${error.name && error.name !== 'Error' ? ` (${error.name})` : ''}.${verbosePointerTail()}`,
    { cause: error }
  );
  // Keep the waiter's error name: isAmbiguousOutcomeError and cause-chain walks read it.
  reduced.name = error.name;
  return markRedactedCause(reduced);
}

export function wrapSteadyStateError(
  this: ECSProvider,
  logicalId: string,
  waitError: unknown,
  cluster: unknown,
  log: MaskedLogSinks,
  offerNoWait = true
): Error {
  const aws = pasteableAwsCommand(log.mask);
  const clusterArg = cluster ? aws` --cluster ${cluster as string}` : aws``;
  const listStopped = aws`aws ecs list-tasks${clusterArg} --desired-status STOPPED`;
  const waitFailure = describeAwsFailure(waitError);
  if (waitFailure.redacted) {
    log.debug(`ECS service ${logicalId} steady-state wait failed: ${waitFailure.detail}`);
  }
  const flagsAvailable = offerNoWait && process.env['CDKD_WAIT_FLAGS_AVAILABLE'] === 'true';
  const timeoutHint =
    flagsAvailable && !(waitError instanceof EcsCircuitBreakerVerdict)
      ? ` To wait longer, raise the limit with --resource-timeout AWS::ECS::Service=${commandHole('duration')}.`
      : '';
  const noWaitHint = flagsAvailable
    ? ' To deploy without waiting for steady state, pass --no-wait.'
    : '';
  const steadyStateError = new Error(
    `ECS service ${logicalIdShown(logicalId)} did not reach steady state: ${waitFailure.summary.replace(/\.$/, '')}. Inspect why its tasks stopped (stopped tasks stay visible for about an hour): ${listStopped.render()}, then ${aws`aws ecs describe-tasks${clusterArg} --tasks '<task-arn>' --query 'tasks[].[stoppedReason,containers[].reason]'`.render()}.${timeoutHint}${noWaitHint}`,
    { cause: waitError }
  );
  return waitFailure.redacted ? markRedactedCause(steadyStateError) : steadyStateError;
}

export async function settleService(
  this: ECSProvider,
  logicalId: string,
  serviceRef: string,
  cluster: string | undefined,
  log: MaskedLogSinks,
  requested: RequestedRollout | undefined,
  skipReason: string | undefined
): Promise<void> {
  if (skipReason !== undefined) {
    this.logger.info(
      log.mask(
        `ECS service ${logicalIdShown(logicalId)} accepted (not waiting for steady state: ${skipReason}).`
      )
    );
    return;
  }
  const waitSteady = async (signal?: AbortSignal): Promise<void> => {
    log.debug(`Waiting for ECS service ${logicalId} to reach steady state...`);
    // The 600s floor is deliberate (a crash loop must not hold a deploy 30m); --resource-timeout
    // only raises it.
    const maxWaitTime = Math.max(600, (resolvedResourceTimeoutMs('AWS::ECS::Service') ?? 0) / 1000);
    const waitEnds = Date.now() + maxWaitTime * 1000;
    const client = this.getClient();
    const breakerVerdict = new AbortController();
    signal?.addEventListener('abort', () => breakerVerdict.abort(), { once: true });
    let failedRollout: Deployment | undefined;
    const watchedClient = {
      send: async (command: DescribeServicesCommand) => {
        const output = await client.send(command);
        if (failedRollout === undefined) {
          failedRollout = failedRequestedDeployment(requested, output?.services?.[0]?.deployments);
          if (failedRollout !== undefined) breakerVerdict.abort();
        }
        return output;
      },
    } as unknown as ECSClient;
    try {
      await waitUntilServicesStable(
        deadlineWaiterConfig(
          {
            client: watchedClient,
            maxWaitTime,
            minDelay: 5,
            maxDelay: 10,
          },
          breakerVerdict.signal
        ),
        { cluster, services: [serviceRef] }
      );
    } catch (waiterError) {
      rethrowIfDeadlineStopped(waiterError);
      if (failedRollout !== undefined) {
        log.debug(
          `ECS service ${logicalId} deployment ${failedRollout.id ?? '(no id)'} FAILED: ${failedRollout.rolloutStateReason ?? '(no rollout reason)'}`
        );
        throw wrapBreakerFailedError(failedRollout);
      }
      throw this.wrapWaiterResultError(waiterError, logicalId, log);
    }
    if (failedRollout !== undefined) throw wrapBreakerFailedError(failedRollout);
    // The waiter can succeed seconds before the PRIMARY deployment's rolloutState turns COMPLETED.
    let graceEnds = Date.now() + ROLLOUT_GRACE_MS;
    let settledDeployment: Deployment | undefined;
    for (;;) {
      throwIfReadinessAborted(signal);
      const settled = await this.getClient().send(
        new DescribeServicesCommand({
          cluster,
          services: [serviceRef],
        })
      );
      const deployments = settled?.services?.[0]?.deployments;
      const failedNow = failedRequestedDeployment(requested, deployments);
      if (failedNow !== undefined) throw wrapBreakerFailedError(failedNow);
      settledDeployment = deployments && deployments.length === 1 ? deployments[0] : undefined;
      const rolloutState = settledDeployment?.rolloutState;
      if (settledDeployment !== undefined && rolloutState === 'FAILED') {
        throw wrapBreakerFailedError(settledDeployment);
      }
      if (rolloutState === undefined || rolloutState === 'COMPLETED') break;
      // A container that starts and exits looks steady for a moment, and ECS may never fail its
      // rollout, so the grace window restarts whenever the deployment is short of tasks.
      if (isShortOfTasks(settledDeployment)) {
        if (Date.now() >= waitEnds) throw new EcsUnsteadyRolloutError();
        graceEnds = Date.now() + ROLLOUT_GRACE_MS;
      }
      if (Date.now() >= graceEnds) {
        log.warn(
          `ECS service ${logicalId} is steady but its rollout is still ${rolloutState} after the post-stability grace window; continuing`
        );
        break;
      }
      await abortableSleep(settleRolloutDelays.sleep, 3_000, signal);
    }
    const supersededBy = rolloutSupersededBy(requested, settledDeployment);
    if (supersededBy !== undefined) {
      log.debug(
        `ECS service ${logicalId} settled deployment ${settledDeployment?.id ?? '(no id)'}: ${settledDeployment?.rolloutStateReason ?? '(no rollout reason)'}`
      );
      throw new EcsCircuitBreakerVerdict(
        `its deployment circuit breaker rolled the rollout back: the service settled on ${supersededBy}, not on the deployment this update started (${describeRollout({ id: requested!.deploymentId, taskDefinition: requested!.taskDefinition })}). The new tasks failed to start or failed their health checks`
      );
    }
    log.debug(`ECS service ${logicalId} reached steady state`);
  };
  if (process.env['CDKD_NO_WAIT'] !== 'true') {
    await waitSteady();
    return;
  }
  deferReadiness(logicalId, 'AWS::ECS::Service', serviceRef, waitSteady);

  const aws = pasteableAwsCommand(log.mask);
  const clusterArg = cluster ? aws` --cluster ${cluster}` : aws``;
  this.logger.info(
    log.mask(
      `ECS service ${logicalIdShown(logicalId)} accepted (not waiting for steady state under --no-wait). ` +
        `To wait manually: ${aws`aws ecs wait services-stable${clusterArg} --services ${serviceRef}`.render()}`
    )
  );
}
