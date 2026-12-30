import type { ECSProvider } from '../ecs-provider.js';
import { identityTimestamp } from '../../../deployment/recorded-identity-attributes.js';
import {
  ECSClient,
  CreateServiceCommand,
  DeleteServiceCommand,
  DescribeServicesCommand,
  type DescribeServicesCommandOutput,
  waitUntilServicesStable,
  type Deployment,
  type Service,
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
import {
  markLateRoleRefusal,
  type UnassumedRole,
} from '../../../deployment/retryable-errors/late-role-refusal.js';
import { generatedNameFor } from '../../resource-name.js';
import { isPlainImportValue, VALUE_NOT_SHOWN } from '../../import-helpers.js';
import { logicalIdShown } from '../../composite-id.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import type { ResourceCreateResult, CreateContext } from '../../../types/resource.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { commandHole } from '../../../utils/pasteable-command.js';
import {
  sdkWaitCapMs,
  sdkWaiterSeconds,
  withinEnclosingDeadlineMs,
} from '../../resource-timeout-registry.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import {
  hasErrorName,
  nameHeldBefore,
  skippedCleanupText,
  type NameHeldBefore,
} from '../create-ownership.js';
import { settleAmbiguousCreateService } from './service-create-ambiguous.js';
import { injectiveKey } from '../../../state/record-keys.js';
import { readsStatusAgain } from '../../status-read-again.js';
import { startInterruptWatch } from '../../interrupt-watch.js';
import { emptyServiceStructRefusal } from './empty-structs.js';
import { unassumedRolesOf, unassumedRolesText } from './unassumed-roles.js';
import {
  convertTags,
  settleRolloutDelays,
  type RequestedRollout,
  requestedRolloutOf,
  failedRequestedDeployment,
  describeRollout,
  EcsCircuitBreakerVerdict,
  noteServiceAtVerdict,
  EcsRolloutIncompleteError,
  DRAIN_WAIT_MS,
  serviceInactiveWait,
  ROLLOUT_GRACE_MS,
  rolloutBakes,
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
  enclosingDeadlineExpired,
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
  const nameKey = injectiveKey(String(properties['Cluster'] ?? ''), serviceName);
  const refusedBefore = this.servicesToCreateAgain.get(nameKey);

  try {
    // CreateService with identical parameters returns an existing ACTIVE service, which cleanup
    // must not delete.
    const skipReason = controllerSkipsWait(properties);
    const heldBeforeMeasured =
      process.env['CDKD_NO_WAIT'] !== 'true' && skipReason === undefined && !replayingState;
    let heldBefore: NameHeldBefore = heldBeforeMeasured
      ? await nameHeldBefore(
          () =>
            this.serviceNameHeld(
              properties['Cluster'] as string | undefined,
              serviceName,
              refusedBefore !== undefined
            ),
          (error) => hasErrorName(error, ['ClusterNotFoundException'])
        )
      : 'free';
    // This deploy freed the name itself, so a failed read is no reason to leave the next service.
    if (refusedBefore !== undefined && heldBefore === 'unknown') heldBefore = 'free';

    const sendCreateOnce = async (command: CreateServiceCommand) => {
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
            ownDraining: refusedBefore !== undefined,
          },
          log
        );
        if (survivorArn !== undefined) {
          reportCreatedResource(logicalId, resourceType, survivorArn);
        }
        throw createError;
      }
    };
    const sendCreate = async (command: CreateServiceCommand) => {
      try {
        return await sendCreateOnce(command);
      } catch (createError) {
        if (!isDrainingRefusal(createError)) throw createError;
        log.warn(
          `ECS service ${logicalId}: a deleted service of the same name is still draining; waiting until ECS releases the name`
        );
        const nameReleased = drainingNameWait(
          () => this.serviceNameHeld(properties['Cluster'] as string | undefined, serviceName),
          (error) => readsStatusAgain(error, log, `ECS service ${logicalId}`),
          `ECS service ${logicalId} name release wait`
        );
        for (;;) {
          if (!(await nameReleased())) throw createError;
          heldBefore = 'free';
          try {
            return await sendCreateOnce(command);
          } catch (retryError) {
            if (!isDrainingRefusal(retryError)) throw retryError;
          }
        }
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

    const acceptedAtMs = Date.now();
    const service = response.service;
    if (!service || !service.serviceArn) {
      throw new Error('CreateService did not return service ARN');
    }

    log.debug(`Successfully created ECS service ${logicalId}: ${service.serviceArn}`);
    this.servicesToCreateAgain.delete(nameKey);
    if (heldBefore === 'free') {
      reportCreatedResource(logicalId, resourceType, service.serviceArn);
    }

    const requested = requestedRolloutOf(service);
    // Delete only on create: on update this would destroy a running, recorded service.
    try {
      await this.settleService(
        logicalId,
        service.serviceName ?? service.serviceArn,
        properties['Cluster'] as string | undefined,
        log,
        requested,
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
          copyIdentity: identityTimestamp(service.createdAt),
        };
      }
      const unassumed = await unassumedRolesOf.call(
        this,
        waitError,
        requested,
        properties['Cluster'] as string | undefined,
        service.serviceArn,
        log
      );
      const aws = pasteableAwsCommand(log.mask);
      // Keep the truthiness test: dropping --cluster for a non-string cluster would target the
      // default cluster.
      const cleanupCluster = properties['Cluster'] as string | undefined;
      const clusterArg = cleanupCluster ? aws` --cluster ${cleanupCluster}` : aws``;
      const listStopped = aws`aws ecs list-tasks${clusterArg} --desired-status STOPPED`;
      const deleteCommand = aws`aws ecs delete-service${clusterArg} --service ${service.serviceArn} --force`;
      let deleted = false;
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
            deleted = true;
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
      if (unassumed.length > 0 && waitError instanceof Error) {
        markLateRoleRefusal(waitError, { roles: unassumed, acceptedAtMs, resendable: deleted });
        if (deleted) this.servicesToCreateAgain.set(nameKey, unassumed);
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

    return {
      physicalId: service.serviceArn,
      attributes: {
        ServiceArn: service.serviceArn,
        Name: service.serviceName,
      },
      copyIdentity: identityTimestamp(service.createdAt),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(log.mask, error, (text) => {
      const wrapped = new ProvisioningError(
        `Failed to create ECS service ${logicalIdShown(logicalId)}: ${text}${isDrainingRefusal(error) ? unassumedRolesText(refusedBefore ?? []) : ''}`,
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

export function isDrainingRefusal(error: unknown): boolean {
  return (
    hasErrorName(error, ['InvalidParameterException']) &&
    error instanceof Error &&
    /service that is still draining/i.test(error.message)
  );
}

/**
 * Each call waits until the name is released, all within one limit. False when it is still held
 * then or cannot be read. Ctrl-C throws, so no create is sent after it.
 */
function drainingNameWait(
  held: () => Promise<boolean>,
  readAgain: (error: unknown) => boolean,
  what: string
): () => Promise<boolean> {
  const deadline = serviceInactiveWait.now() + sdkWaitCapMs('AWS::ECS::Service', DRAIN_WAIT_MS);
  return async () => {
    const watch = startInterruptWatch(what);
    try {
      while (serviceInactiveWait.now() < deadline) {
        await serviceInactiveWait.sleep(3_000);
        if (watch.isInterrupted()) throw watch.onInterrupted();
        let stillHeld = true;
        try {
          stillHeld = await held();
        } catch (error) {
          if (!watch.isInterrupted() && !readAgain(error)) return false;
        }
        if (watch.isInterrupted()) throw watch.onInterrupted();
        if (!stillHeld) return !enclosingDeadlineExpired();
      }
      return false;
    } finally {
      watch.dispose();
    }
  };
}

export async function serviceNameHeld(
  this: ECSProvider,
  cluster: string | undefined,
  serviceName: string,
  ownDraining = false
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
  const status = services[0]!.status;
  return status !== 'INACTIVE' && !(ownDraining && status === 'DRAINING');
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
  offerNoWait = true,
  unassumed: readonly UnassumedRole[] = []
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
    `ECS service ${logicalIdShown(logicalId)} did not reach steady state: ${waitFailure.summary.replace(/\.$/, '')}. Inspect why its tasks stopped (stopped tasks stay visible for about an hour): ${listStopped.render()}, then ${aws`aws ecs describe-tasks${clusterArg} --tasks '<task-arn>' --query 'tasks[].[stoppedReason,containers[].reason]'`.render()}.${timeoutHint}${noWaitHint}${unassumedRolesText(unassumed)}`,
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
    const maxWaitTime = sdkWaiterSeconds('AWS::ECS::Service', 600_000, 5);
    const waitEnds = Date.now() + maxWaitTime * 1000;
    const client = this.getClient();
    const breakerVerdict = new AbortController();
    signal?.addEventListener('abort', () => breakerVerdict.abort(), { once: true });
    let failedRollout: Deployment | undefined;
    let failedService: Service | undefined;
    const watchedClient = {
      send: async (command: DescribeServicesCommand) => {
        const output = await client.send(command);
        if (failedRollout === undefined) {
          failedRollout = failedRequestedDeployment(requested, output?.services?.[0]?.deployments);
          if (failedRollout !== undefined) {
            failedService = output.services?.[0];
            breakerVerdict.abort();
          }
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
        throw wrapBreakerFailedError(failedRollout, failedService);
      }
      throw this.wrapWaiterResultError(waiterError, logicalId, log);
    }
    if (failedRollout !== undefined) throw wrapBreakerFailedError(failedRollout, failedService);
    // The waiter can succeed seconds before the PRIMARY deployment's rolloutState turns COMPLETED.
    const graceEnds = Date.now() + ROLLOUT_GRACE_MS;
    const rolloutEnds =
      Date.now() + withinEnclosingDeadlineMs(Math.max(waitEnds - Date.now(), ROLLOUT_GRACE_MS));
    let settledDeployment: Deployment | undefined;
    let settled: DescribeServicesCommandOutput | undefined;
    for (;;) {
      throwIfReadinessAborted(signal);
      let readError: unknown;
      try {
        settled = await this.getClient().send(
          new DescribeServicesCommand({ cluster, services: [serviceRef] })
        );
      } catch (error) {
        // Failing here deletes a new service that may be healthy; judge by the last answer instead.
        if (!readsStatusAgain(error, log, `ECS service ${logicalId}`)) throw error;
        readError = error;
      }
      const service = settled?.services?.[0];
      const deployments = service?.deployments;
      const failedNow = failedRequestedDeployment(requested, deployments);
      if (failedNow !== undefined) throw wrapBreakerFailedError(failedNow, service);
      settledDeployment = deployments && deployments.length === 1 ? deployments[0] : undefined;
      const rolloutState = settledDeployment?.rolloutState;
      if (settledDeployment !== undefined && rolloutState === 'FAILED') {
        throw wrapBreakerFailedError(settledDeployment, service);
      }
      const unsettled =
        readError !== undefined ||
        (settled?.failures?.length ?? 0) > 0 ||
        settled?.services?.length === 0 ||
        (deployments !== undefined && deployments.length !== 1);
      if (!unsettled && (rolloutState === undefined || rolloutState === 'COMPLETED')) break;
      // The waiter compares task counts only, so tasks that keep exiting or failing health checks
      // can pass it. Only COMPLETED proves the rollout.
      const now = Date.now();
      if (now >= Math.min(graceEnds, rolloutEnds) && rolloutBakes(service)) {
        log.warn(
          `ECS service ${logicalId} is steady but its rollout is still baking (${rolloutState ?? 'IN_PROGRESS'}); continuing without its verdict`
        );
        break;
      }
      if (now >= rolloutEnds) throw readError ?? new EcsRolloutIncompleteError();
      await abortableSleep(settleRolloutDelays.sleep, 3_000, signal);
    }
    const supersededBy = rolloutSupersededBy(requested, settledDeployment);
    if (supersededBy !== undefined) {
      log.debug(
        `ECS service ${logicalId} settled deployment ${settledDeployment?.id ?? '(no id)'}: ${settledDeployment?.rolloutStateReason ?? '(no rollout reason)'}`
      );
      throw noteServiceAtVerdict(
        new EcsCircuitBreakerVerdict(
          `its deployment circuit breaker rolled the rollout back: the service settled on ${supersededBy}, not on the deployment this update started (${describeRollout({ id: requested!.deploymentId, taskDefinition: requested!.taskDefinition })}). The new tasks failed to start or failed their health checks`
        ),
        settled?.services?.[0]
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
