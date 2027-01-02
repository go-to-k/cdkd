import type { ECSProvider } from '../ecs-provider.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  CreateClusterCommand,
  DeleteClusterCommand,
  DescribeClustersCommand,
  DescribeServicesCommand,
  DescribeTasksCommand,
  ListTasksCommand,
  PutClusterCapacityProvidersCommand,
  UpdateClusterCommand,
  RegisterTaskDefinitionCommand,
  DeregisterTaskDefinitionCommand,
  DescribeTaskDefinitionCommand,
  type RegisterTaskDefinitionCommandOutput,
  type NetworkMode,
  type Compatibility,
  type PidMode,
  type IpcMode,
  type IsolationMode,
  type TrustedExecutionConfiguration,
} from '@aws-sdk/client-ecs';
import { isDeepStrictEqual } from 'node:util';
import {
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../../utils/error-handler.js';
import { generatedNameFor } from '../../resource-name.js';
import { assertRegionMatch, type DeleteContext } from '../../region-check.js';
import { refuseMalformedDesiredTags, type CfnTagEntry } from '../../tag-list.js';
import type {
  ResourceCreateResult,
  CreateContext,
  ResourceUpdateResult,
  UpdateContext,
} from '../../../types/resource.js';
import { maskerOrIdentity, type MaskedLogSinks } from '../../masked-retry-logger.js';
import { unchangedBehindSecretReference } from '../../secret-reference-immutable.js';
import { replayedSendWindow } from '../ambiguous-create.js';
import {
  registerTaskDefinitionLatch,
  taskDefinitionsRegisteredByThisProcess,
  convertTags,
  isEcsErrorNamed,
  markNotGoneOnNotFoundClass,
  serviceInactiveWait,
} from './shared.js';
import {
  capacityProvidersChanged,
  heldCapacityProviders,
  clusterWriteNeedsSettle,
  sendWhenAttachmentsSettle,
  waitForClusterSettled,
  waitForOwnCapacityProviderPut,
} from './cluster-attachments.js';
import { markCreatedBeforeFailure } from '../../auxiliary-failure.js';
import { reportCreatedResource } from '../../created-resource-sink.js';
import {
  restoredClusterConfiguration,
  restoredClusterSettings,
  restoredServiceConnectDefaults,
} from './cluster-rollback-restore.js';
import { keptFields } from '../../kept-list-members.js';
import { logicalIdShown } from '../../composite-id.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { sdkWaitCapMs } from '../../resource-timeout-registry.js';

export function clusterCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { desiredTags: CfnTagEntry[] } {
  return { desiredTags: refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId) };
}

export async function createCluster(
  this: ECSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  log.debug(`Creating ECS cluster ${logicalId}`);
  const { desiredTags } = clusterCreatePreflight(logicalId, resourceType, properties);
  const client = this.getClient();

  const clusterName =
    (properties['ClusterName'] as string | undefined) ||
    (this.generatedCreateName(resourceType, logicalId, properties) as string);

  let createdName: string | undefined;
  try {
    const response = await client.send(
      new CreateClusterCommand({
        clusterName,
        capacityProviders: properties['CapacityProviders'] as string[] | undefined,
        defaultCapacityProviderStrategy: this.convertCapacityProviderStrategy(
          properties['DefaultCapacityProviderStrategy'] as
            | Array<Record<string, unknown>>
            | undefined
        ),
        configuration: this.convertClusterConfiguration(
          properties['Configuration'] as Record<string, unknown> | undefined
        ),
        settings: properties['ClusterSettings']
          ? (properties['ClusterSettings'] as Array<Record<string, unknown>>).map((s) => ({
              name: (s['Name'] || s['name']) as string as 'containerInsights',
              value: ((s['Value'] || s['value']) as string) ?? undefined,
            }))
          : undefined,
        serviceConnectDefaults: properties['ServiceConnectDefaults']
          ? {
              namespace: (properties['ServiceConnectDefaults'] as Record<string, unknown>)[
                'Namespace'
              ] as string,
            }
          : undefined,
        tags: convertTags(desiredTags),
      })
    );

    const cluster = response.cluster;
    if (!cluster || !cluster.clusterArn) {
      throw new Error('CreateCluster did not return cluster ARN');
    }

    const physicalId = cluster.clusterName ?? clusterName;
    if (clusterWriteNeedsSettle(Boolean(properties['ServiceConnectDefaults']), cluster)) {
      createdName = physicalId;
      reportCreatedResource(logicalId, resourceType, physicalId);
      await waitForClusterSettled(client, logicalId, physicalId, log, cluster, {
        staleReadGracePolls: 0,
      });
    }

    log.debug(`Successfully created ECS cluster ${logicalId}: ${cluster.clusterArn}`);

    // Record the name AWS returns, not the requested one, in case ECS folds the spelling.
    return {
      physicalId,
      attributes: {
        Arn: cluster.clusterArn,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    const thrown = this.wrapCaughtError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create ECS cluster ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          clusterName,
          cause
        )
    );
    if (createdName !== undefined) {
      markCreatedBeforeFailure(thrown, logicalId, resourceType, createdName);
    }
    throw thrown;
  }
}

export async function updateCluster(
  this: ECSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  replayingState = false,
  restoredObservedProperties?: Readonly<Record<string, unknown>>,
  desiredFromAwsReadback = false
): Promise<ResourceUpdateResult> {
  const shownCluster = log.value(physicalId);
  log.debug(`Updating ECS cluster ${logicalId}: ${shownCluster}`);
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const client = this.getClient();

  try {
    const declaresCapacityProviders = Boolean(
      properties['CapacityProviders'] || properties['DefaultCapacityProviderStrategy']
    );
    const sentCapacityProviders = declaresCapacityProviders
      ? capacityProvidersChanged(properties, previousProperties)
      : heldCapacityProviders(previousProperties);
    if (sentCapacityProviders) {
      const putResponse = await sendWhenAttachmentsSettle(client, logicalId, physicalId, log, () =>
        client.send(
          new PutClusterCapacityProvidersCommand({
            cluster: physicalId,
            capacityProviders: (properties['CapacityProviders'] as string[]) || [],
            defaultCapacityProviderStrategy:
              this.convertCapacityProviderStrategy(
                properties['DefaultCapacityProviderStrategy'] as
                  | Array<Record<string, unknown>>
                  | undefined
              ) || [],
          })
        )
      );
      log.debug(`Updated capacity providers for ECS cluster ${shownCluster}`);
      // Wait after every Put: same-deploy dependents must not meet a still-attaching cluster.
      await waitForOwnCapacityProviderPut(client, logicalId, physicalId, log, putResponse?.cluster);
    }

    // CloudFormation keeps live settings on removal or `ClusterSettings: []`; `[]` from a `drift
    // --revert` AWS readback is real and is sent.
    const settingsOf = (bag: Record<string, unknown>): unknown => {
      const value = bag['ClusterSettings'];
      return !desiredFromAwsReadback && Array.isArray(value) && value.length === 0
        ? undefined
        : value;
    };
    const desired: Record<string, unknown> = {
      ...properties,
      ClusterSettings: settingsOf(properties),
    };
    const previous: Record<string, unknown> = {
      ...previousProperties,
      ClusterSettings: settingsOf(previousProperties),
    };
    const keptOnRemoval = (key: string): boolean => !replayingState && desired[key] == null;
    const replay = replayingState ? { restoredObservedProperties, log, logicalId } : undefined;
    const restoring = (key: string): boolean =>
      replay !== undefined && desired[key] == null && previous[key] != null;
    const settingsChanged =
      !keptOnRemoval('ClusterSettings') &&
      JSON.stringify(previous['ClusterSettings'] ?? null) !==
        JSON.stringify(desired['ClusterSettings'] ?? null);
    const configChanged =
      JSON.stringify(previousProperties['Configuration'] ?? null) !==
      JSON.stringify(properties['Configuration'] ?? null);
    const svcConnectChanged =
      !keptOnRemoval('ServiceConnectDefaults') &&
      JSON.stringify(previousProperties['ServiceConnectDefaults'] ?? null) !==
        JSON.stringify(properties['ServiceConnectDefaults'] ?? null);

    const settingsInput = !settingsChanged
      ? undefined
      : restoring('ClusterSettings')
        ? restoredClusterSettings(replay!)
        : ((desired['ClusterSettings'] as Array<Record<string, unknown>> | undefined) ?? []).map(
            (s) => ({
              name: (s['Name'] || s['name']) as 'containerInsights',
              value: ((s['Value'] || s['value']) as string) ?? undefined,
            })
          );
    const svcConnectInput = !svcConnectChanged
      ? undefined
      : restoring('ServiceConnectDefaults')
        ? restoredServiceConnectDefaults(replay!)
        : properties['ServiceConnectDefaults']
          ? {
              namespace: (properties['ServiceConnectDefaults'] as Record<string, unknown>)[
                'Namespace'
              ] as string,
            }
          : undefined;
    const configurationInput = !configChanged
      ? undefined
      : replay !== undefined
        ? restoredClusterConfiguration(
            properties['Configuration'],
            previousProperties['Configuration'],
            replay
          )
        : this.convertClusterConfiguration(
            properties['Configuration'] as Record<string, unknown> | undefined
          );

    if (
      settingsInput !== undefined ||
      configurationInput !== undefined ||
      svcConnectInput !== undefined
    ) {
      const updateResponse = await sendWhenAttachmentsSettle(
        client,
        logicalId,
        physicalId,
        log,
        () =>
          client.send(
            new UpdateClusterCommand({
              cluster: physicalId,
              ...(settingsInput !== undefined && { settings: settingsInput }),
              ...(configurationInput !== undefined && { configuration: configurationInput }),
              ...(svcConnectInput !== undefined && { serviceConnectDefaults: svcConnectInput }),
            })
          )
      );
      log.debug(
        `Updated ECS cluster ${shownCluster} (settings=${settingsInput !== undefined}, config=${configurationInput !== undefined}, svcConnect=${svcConnectInput !== undefined})`
      );
      if (clusterWriteNeedsSettle(svcConnectInput !== undefined, updateResponse?.cluster)) {
        await waitForClusterSettled(client, logicalId, physicalId, log, updateResponse?.cluster);
      }
    }

    const describeResponse = await client.send(
      new DescribeClustersCommand({ clusters: [physicalId] })
    );
    const cluster = describeResponse.clusters?.[0];

    if (cluster?.clusterArn) {
      await this.applyTagDiff(
        cluster.clusterArn,
        resourceType,
        logicalId,
        previousProperties['Tags'],
        properties['Tags'],
        log
      );
    }

    return {
      physicalId,
      wasReplaced: false,
      attributes: {
        Arn: cluster?.clusterArn,
      },
      // A rollback restores the settings it saved, so those are what AWS has to show.
      ...(settingsInput === undefined
        ? keptFields(resourceType, properties, desiredFromAwsReadback)
        : {}),
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update ECS cluster ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
}

const STOPPING_TASKS_WAIT_MS = 10 * 60_000;
const STOPPING_TASKS_POLL_MS = 5_000;
const DESCRIBE_SERVICES_MAX = 10;

/** Tasks of a deleted service hold the cluster until they stop; any other task holds it for good. */
async function deleteClusterAfterItsTasks(
  this: ECSProvider,
  logicalId: string,
  physicalId: string
): Promise<void> {
  const client = this.getClient();
  const deadline =
    serviceInactiveWait.now() + sdkWaitCapMs('AWS::ECS::Cluster', STOPPING_TASKS_WAIT_MS);
  const noTimeLeft = (): boolean => serviceInactiveWait.now() + STOPPING_TASKS_POLL_MS > deadline;
  let refusal: unknown;
  for (let waited = false; ; waited = true) {
    throwIfDeadlineExpired(refusal);
    try {
      await client.send(new DeleteClusterCommand({ cluster: physicalId }));
      return;
    } catch (error) {
      if (
        !isEcsErrorNamed(error, ['ClusterContainsTasksException']) ||
        noTimeLeft() ||
        !(await everyTaskIsStopping.call(this, physicalId, noTimeLeft)) ||
        noTimeLeft()
      ) {
        throw error;
      }
      refusal = error;
    }
    if (!waited) {
      this.logger.info(
        safeMsg`ECS cluster ${logicalIdShown(logicalId)} still has tasks that are stopping; waiting for them before deleting it`
      );
    }
    await serviceInactiveWait.sleep(STOPPING_TASKS_POLL_MS);
    if (serviceInactiveWait.now() > deadline) throw refusal;
  }
}

/**
 * ECS keeps the tasks of a deleted service meant to run for minutes, so the service decides, not
 * the task. A failed read answers false: AWS's own refusal is then reported.
 */
async function everyTaskIsStopping(
  this: ECSProvider,
  cluster: string,
  noTimeLeft: () => boolean
): Promise<boolean> {
  const client = this.getClient();
  try {
    const services = new Set<string>();
    let nextToken: string | undefined;
    do {
      const page = await client.send(
        new ListTasksCommand({ cluster, desiredStatus: 'RUNNING', nextToken })
      );
      if (!Array.isArray(page.taskArns)) return false;
      nextToken = page.nextToken;
      if (nextToken !== undefined && noTimeLeft()) return false;
      if (page.taskArns.length === 0) continue;
      const { tasks = [], failures = [] } = await client.send(
        new DescribeTasksCommand({ cluster, tasks: page.taskArns })
      );
      if (failures.some(({ reason }) => reason !== 'MISSING')) return false;
      for (const { group } of tasks) {
        if (group?.startsWith('service:') !== true) return false;
        services.add(group.slice('service:'.length));
      }
    } while (nextToken !== undefined);
    const names = [...services];
    for (let at = 0; at < names.length; at += DESCRIBE_SERVICES_MAX) {
      const described = await client.send(
        new DescribeServicesCommand({
          cluster,
          services: names.slice(at, at + DESCRIBE_SERVICES_MAX),
        })
      );
      if (!Array.isArray(described.services)) return false;
      if (described.failures?.some(({ reason }) => reason !== 'MISSING')) return false;
      if (described.services.some(({ status }) => status === 'ACTIVE')) return false;
    }
    return true;
  } catch (error) {
    this.logger.debug(
      safeMsg`Could not read the tasks of an ECS cluster: ${error instanceof Error ? error.name : 'unknown error'}`
    );
    return false;
  }
}

export async function deleteCluster(
  this: ECSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting ECS cluster ${logicalId}: ${physicalId}`);
  const client = this.getClient();

  try {
    await deleteClusterAfterItsTasks.call(this, logicalId, physicalId);
    this.logger.debug(`Successfully deleted ECS cluster ${logicalId}`);
  } catch (error) {
    if (this.isClusterNotFoundException(error)) {
      const clientRegion = await client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`ECS cluster ${physicalId} not found, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const refused = markNotGoneOnNotFoundClass(
      error,
      this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete ECS cluster ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      )
    );
    throw refused;
  }
}

export async function getClusterAttribute(
  this: ECSProvider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  const client = this.getClient();
  const response = await client.send(new DescribeClustersCommand({ clusters: [physicalId] }));
  const cluster = response.clusters?.[0];
  if (!cluster) return undefined;

  switch (attributeName) {
    case 'Arn':
      return cluster.clusterArn;
    default:
      return undefined;
  }
}

// cfn-verdict: ecs-trusted-execution-non-object (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * Refuse a non-object, even on replay: a revision is immutable, so dropping it would register one
 * without the requested isolation.
 */
function convertTrustedExecutionConfiguration(
  config: unknown,
  resourceType: string,
  logicalId: string
): TrustedExecutionConfiguration | undefined {
  if (config === undefined || config === null) return undefined;
  if (typeof config !== 'object' || Array.isArray(config)) {
    throw new ProvisioningError(
      `ECS task definition ${logicalId}: TrustedExecutionConfiguration must be an object, got ${Array.isArray(config) ? 'an array' : typeof config}`,
      resourceType,
      logicalId
    );
  }
  const block = config as Record<string, unknown>;
  return {
    isolationMode: block['IsolationMode'] as IsolationMode | undefined,
    attestationPolicy: block['AttestationPolicy'] as string | undefined,
  };
}

export function taskDefinitionCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): {
  desiredTags: CfnTagEntry[];
  trustedExecutionConfiguration: TrustedExecutionConfiguration | undefined;
} {
  const desiredTags = refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId);
  const trustedExecutionConfiguration = convertTrustedExecutionConfiguration(
    properties['TrustedExecutionConfiguration'],
    resourceType,
    logicalId
  );
  return { desiredTags, trustedExecutionConfiguration };
}

export async function createTaskDefinition(
  this: ECSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  log: MaskedLogSinks
): Promise<ResourceCreateResult> {
  log.debug(`Creating ECS task definition ${logicalId}`);
  const { desiredTags, trustedExecutionConfiguration } = taskDefinitionCreatePreflight(
    logicalId,
    resourceType,
    properties
  );
  const family =
    (properties['Family'] as string | undefined) ||
    generatedNameFor('AWS::ECS::TaskDefinition', logicalId);

  try {
    const orphanWindow = registerTaskDefinitionLatch.take(logicalId);
    if (orphanWindow !== undefined) {
      await this.reportPossibleOrphanTaskDefinitions(logicalId, family, orphanWindow, log);
    }
    const attemptStartMs = Date.now();
    let response: RegisterTaskDefinitionCommandOutput;
    try {
      response = await this.getTaskDefinitionCreateClient().send(
        new RegisterTaskDefinitionCommand({
          family,
          containerDefinitions: this.convertContainerDefinitions(
            properties['ContainerDefinitions'] as Array<Record<string, unknown>> | undefined
          ),
          cpu: properties['Cpu'] as string | undefined,
          memory: properties['Memory'] as string | undefined,
          networkMode: properties['NetworkMode'] as NetworkMode | undefined,
          requiresCompatibilities: properties['RequiresCompatibilities'] as
            | Compatibility[]
            | undefined,
          executionRoleArn: properties['ExecutionRoleArn'] as string | undefined,
          taskRoleArn: properties['TaskRoleArn'] as string | undefined,
          volumes: this.convertVolumes(
            properties['Volumes'] as Array<Record<string, unknown>> | undefined
          ),
          placementConstraints: this.convertTaskDefinitionPlacementConstraints(
            properties['PlacementConstraints'] as Array<Record<string, unknown>> | undefined
          ),
          tags: convertTags(desiredTags),
          runtimePlatform: this.convertRuntimePlatform(
            properties['RuntimePlatform'] as Record<string, unknown> | undefined
          ),
          proxyConfiguration: this.convertProxyConfiguration(
            properties['ProxyConfiguration'] as Record<string, unknown> | undefined
          ),
          pidMode: properties['PidMode'] as PidMode | undefined,
          ipcMode: properties['IpcMode'] as IpcMode | undefined,
          ephemeralStorage: this.convertEphemeralStorage(
            properties['EphemeralStorage'] as Record<string, unknown> | undefined
          ),
          enableFaultInjection: properties['EnableFaultInjection'] as boolean | undefined,
          trustedExecutionConfiguration,
        })
      );
    } catch (error) {
      registerTaskDefinitionLatch.noteFailure(logicalId, error, attemptStartMs, orphanWindow);
      throw error;
    }

    const taskDef = response.taskDefinition;
    if (!taskDef || !taskDef.taskDefinitionArn) {
      throw new Error('RegisterTaskDefinition did not return task definition ARN');
    }
    taskDefinitionsRegisteredByThisProcess.add(taskDef.taskDefinitionArn);
    const replayWindow = replayedSendWindow(response, attemptStartMs);
    if (replayWindow !== undefined) {
      await this.reportPossibleOrphanTaskDefinitions(logicalId, family, replayWindow, log);
    }

    log.debug(
      `Successfully created ECS task definition ${logicalId}: ${taskDef.taskDefinitionArn}`
    );

    return {
      physicalId: taskDef.taskDefinitionArn,
      attributes: {
        TaskDefinitionArn: taskDef.taskDefinitionArn,
      },
    };
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to create ECS task definition ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          undefined,
          cause
        )
    );
  }
}

export async function updateTaskDefinition(
  this: ECSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  log: MaskedLogSinks,
  maskSecrets: UpdateContext['maskSecrets']
): Promise<ResourceUpdateResult> {
  // TrustedExecutionConfiguration is immutable on a revision, so refuse any change; a
  // secret-derived AttestationPolicy refuses even a Tags-only update.
  let movedOutsideTags = false;
  for (const key of new Set([...Object.keys(properties), ...Object.keys(previousProperties)])) {
    if (key === 'Tags' || isDeepStrictEqual(properties[key], previousProperties[key])) continue;
    if (
      await unchangedBehindSecretReference({
        resourceType,
        key,
        desired: properties[key],
        previous: previousProperties[key],
        maskSecrets,
      })
    ) {
      continue;
    }
    movedOutsideTags = true;
    break;
  }
  if (movedOutsideTags) {
    throw new ResourceUpdateNotSupportedError(
      'AWS::ECS::TaskDefinition',
      logicalId,
      `ECS TaskDefinition revisions are immutable on AWS — there is no UpdateTaskDefinition API; every change but Tags registers a new revision via RegisterTaskDefinition. Re-deploy with ${deployReplaceCommand()}, or destroy + redeploy the stack.`
    );
  }
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  log.debug(`Updating tags of ECS task definition ${logicalId}: ${physicalId}`);
  try {
    await this.applyTagDiff(
      physicalId,
      resourceType,
      logicalId,
      previousProperties['Tags'],
      properties['Tags'],
      log
    );
  } catch (error) {
    const cause = error instanceof Error ? error : undefined;
    throw this.wrapCaughtError(
      log.mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to update ECS task definition ${logicalId}: ${text}`,
          resourceType,
          logicalId,
          physicalId,
          cause
        )
    );
  }
  return {
    physicalId,
    wasReplaced: false,
    attributes: { TaskDefinitionArn: physicalId },
  };
}

export async function deleteTaskDefinition(
  this: ECSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  context?: DeleteContext
): Promise<void> {
  this.logger.debug(`Deleting ECS task definition ${logicalId}: ${physicalId}`);
  const client = this.getClient();

  try {
    await client.send(new DeregisterTaskDefinitionCommand({ taskDefinition: physicalId }));
    this.logger.debug(`Successfully deregistered ECS task definition ${logicalId}`);
  } catch (error) {
    if (this.isNotFoundException(error)) {
      const clientRegion = await client.config.region();
      assertRegionMatch(clientRegion, context?.expectedRegion, resourceType, logicalId, physicalId);
      this.logger.debug(`ECS task definition ${physicalId} not found, skipping deletion`);
      return;
    }
    const cause = error instanceof Error ? error : undefined;
    const refused = markNotGoneOnNotFoundClass(
      error,
      this.wrapCaughtError(
        maskerOrIdentity(context?.maskSecrets),
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete ECS task definition ${logicalId}: ${text}`,
            resourceType,
            logicalId,
            physicalId,
            cause
          )
      )
    );
    throw refused;
  }
}

export async function getTaskDefinitionAttribute(
  this: ECSProvider,
  physicalId: string,
  attributeName: string
): Promise<unknown> {
  const client = this.getClient();
  const response = await client.send(
    new DescribeTaskDefinitionCommand({ taskDefinition: physicalId })
  );
  const taskDef = response.taskDefinition;
  if (!taskDef) return undefined;

  switch (attributeName) {
    case 'TaskDefinitionArn':
      return taskDef.taskDefinitionArn;
    default:
      return undefined;
  }
}
