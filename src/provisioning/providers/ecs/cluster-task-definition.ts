import type { ECSProvider } from '../ecs-provider.js';
import { deployReplaceCommand } from '../../../utils/pasteable-command.js';
import {
  CreateClusterCommand,
  DeleteClusterCommand,
  DescribeClustersCommand,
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
  markNotGoneOnNotFoundClass,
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

// ─── AWS::ECS::Cluster ──────────────────────────────────────────

/**
 * `createCluster()`'s pre-flight: every check it makes on the bag before any
 * AWS call. It makes no call, so a destroy-then-create replacement runs it
 * before deleting the old cluster (`refuseCreate`, go-to-k/cdkd#7627).
 */
export function clusterCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): { desiredTags: CfnTagEntry[] } {
  // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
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

  // Set once a create that must settle returned; the wait's failure leaves
  // the cluster with no state record.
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
    // go-to-k/cdkd#7132: a cluster created with ServiceConnectDefaults reads
    // PROVISIONING (attachments UPDATE_IN_PROGRESS) for ~20 s, and
    // CloudFormation completes only once it reads ACTIVE. Reported before the
    // wait (go-to-k/cdkd#5511), so a failed or timed-out wait still journals
    // the cluster for --revert-failed.
    if (clusterWriteNeedsSettle(Boolean(properties['ServiceConnectDefaults']), cluster)) {
      createdName = physicalId;
      reportCreatedResource(logicalId, resourceType, physicalId);
      await waitForClusterSettled(client, logicalId, physicalId, log, cluster, {
        staleReadGracePolls: 0,
      });
    }

    log.debug(`Successfully created ECS cluster ${logicalId}: ${cluster.clusterArn}`);

    // The name AWS answers with, not the one requested: were ECS to fold a
    // spelling, a record of the requested one would name a cluster that
    // does not exist under it (go-to-k/cdkd#3937 review).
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
    // The cluster exists: name it for the failed-CREATE journal.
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
  /** `UpdateContext.replayingState`: a rollback revert arm. */
  replayingState = false,
  /** `UpdateContext.restoredObservedProperties`, read only when `replayingState`. */
  restoredObservedProperties?: Readonly<Record<string, unknown>>,
  /** `UpdateContext.desiredFromAwsReadback`: a `cdkd drift --revert` bag. */
  desiredFromAwsReadback = false
): Promise<ResourceUpdateResult> {
  // The physical id is the cluster NAME, a template value: masked RAW.
  const shownCluster = log.value(physicalId);
  log.debug(`Updating ECS cluster ${logicalId}: ${shownCluster}`);
  // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
  refuseMalformedDesiredTags(properties['Tags'], resourceType, logicalId, physicalId);
  const client = this.getClient();

  try {
    // go-to-k/cdkd#6562: Put only when the providers differ from the previous
    // side — an unchanged Put still leaves the attachments UPDATE_IN_PROGRESS.
    // Declaring neither clears both when the previous side held either, as
    // CloudFormation does (measured: both lists read back []); the rollback
    // replay's desired side is the old record, so it clears what a failed
    // forward update added.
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
      // After EVERY Put, not only before an UpdateCluster: a same-deploy
      // dependent (a Service on a just-added provider) must not meet a
      // cluster that is still attaching. A failed attachment throws.
      await waitForOwnCapacityProviderPut(client, logicalId, physicalId, log, putResponse?.cluster);
    }

    // Apply ClusterSettings / Configuration / ServiceConnectDefaults via
    // UpdateClusterCommand when any changed. Issue a single call so AWS
    // evaluates the new shape atomically (avoids partial-apply on a
    // per-field call). Skipped entirely when nothing differs so a
    // no-drift round-trip stays mutation-free against AWS.
    //
    // go-to-k/cdkd#7505: a template that REMOVES ClusterSettings or
    // ServiceConnectDefaults sends nothing for it — CloudFormation keeps the
    // live value (measured: containerInsights stays enabled, the default
    // namespace stays set). The rollback revert arms (`replayingState`) put
    // back what AWS held before the failed deploy instead
    // (`cluster-rollback-restore.ts`, #7507).
    //
    // go-to-k/cdkd#7506: a DECLARED empty `ClusterSettings: []` (an `Fn::If`
    // list that empties) is no setting either — CloudFormation keeps the live
    // settings (measured: containerInsights stays enabled), so it reads as
    // absent on both bags a template wrote: a deploy's, and a rollback
    // revert's record, which restores from the snapshot as for an absent one.
    // A `cdkd drift --revert` bag is an AWS readback, where `[]` says the
    // cluster held no settings, so it is still sent there.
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

    // `undefined` sends nothing for that member.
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
      // go-to-k/cdkd#7132: a ServiceConnectDefaults change leaves the
      // attachments UPDATE_IN_PROGRESS for ~14 s after the call, and
      // CloudFormation's update completes only once they settle. A
      // settings-only update reads ACTIVE at once: no read is sent for it.
      if (clusterWriteNeedsSettle(svcConnectInput !== undefined, updateResponse?.cluster)) {
        await waitForClusterSettled(client, logicalId, physicalId, log, updateResponse?.cluster);
      }
    }

    // Describe cluster to get current ARN
    const describeResponse = await client.send(
      new DescribeClustersCommand({ clusters: [physicalId] })
    );
    const cluster = describeResponse.clusters?.[0];

    // Apply tag diff. ECS uses lowercase camelCase tags.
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
    await client.send(new DeleteClusterCommand({ cluster: physicalId }));
    this.logger.debug(`Successfully deleted ECS cluster ${logicalId}`);
  } catch (error) {
    // Handle ClusterNotFoundException for idempotent delete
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

// ─── AWS::ECS::TaskDefinition ───────────────────────────────────

// cfn-verdict: ecs-trusted-execution-non-object (dated in scripts/cfn-verdicts.ts, #8006)
/**
 * CFn `TrustedExecutionConfiguration` -> the RegisterTaskDefinition member
 * (go-to-k/cdkd#6301). Both members map explicitly: the SDK serializer drops
 * a PascalCase key, and the value would silently never reach AWS. A declared
 * non-object is refused before any call rather than dropped: a revision is
 * immutable, so a drop would register one without the isolation the template
 * asked for. It fires on a state replay too, as the schema types the property
 * as an object and CloudFormation refuses the same template.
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

/**
 * `createTaskDefinition()`'s pre-flight: every check it makes on the bag
 * before any AWS call, and the reads the create then uses. It makes no call,
 * so a destroy-then-create replacement runs it before deleting the old
 * revision (`refuseCreate`, go-to-k/cdkd#7627).
 */
export function taskDefinitionCreatePreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  _context?: CreateContext
): {
  desiredTags: CfnTagEntry[];
  trustedExecutionConfiguration: TrustedExecutionConfiguration | undefined;
} {
  // go-to-k/cdkd#3994: a malformed Tags is refused before any call.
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
    // Issue #2080: after an earlier ambiguous attempt, name the revision it
    // may have registered before a second RegisterTaskDefinition is sent.
    // Detection only -- see `orphan-report.ts`.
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
    // Issue #4687: the SDK replayed this RegisterTaskDefinition inside its `send`, so
    // an earlier attempt may have made one too. Detection only.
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

/**
 * ECS TaskDefinitions are immutable revisioned resources: every property
 * change but `Tags` registers a new revision whose `taskDefinitionArn`
 * differs from the cdkd-state physicalId. Routing such a change through
 * `cdkd drift --revert` would silently swap state's physicalId for a
 * freshly-registered revision (and deregister the previous one) without the
 * user's awareness, so it is refused; the deploy path replaces
 * (CREATE→DELETE) on those properties instead.
 *
 * `Tags` is the one property the registry schema leaves updatable
 * (`tagUpdatable`), and CloudFormation tags the SAME revision in place
 * (measured for issue #5392: a tags-only change set said `Modify`,
 * `Replacement: False`, and the revision kept its ARN). So a change whose
 * only moved key is `Tags` is applied with `TagResource` / `UntagResource`.
 *
 * `maskSecrets` is the caller's `context?.maskSecrets`, the raw masker
 * `unchangedBehindSecretReference` compares a recorded `{{resolve:...}}`
 * leaf with (`log.mask` carries derived name needles it must not see).
 */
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
  // A key whose record keeps a secret-derived leaf as its `{{resolve:...}}`
  // reference while the desired side holds the resolved value has not moved
  // (go-to-k/cdkd#4275); the helper's engine gate admits only create-only
  // keys. Every key here but Tags and TrustedExecutionConfiguration is
  // create-only. That one is schema-MUTABLE, yet a revision is immutable on
  // AWS, so a change to it is refused below like any other (go-to-k/cdkd#6301,
  // measured: CloudFormation's handler answers an `add` patch with SUCCESS and
  // leaves the live value unchanged, so this refusal is the deliberate
  // difference — the --replace hint registers a revision that holds the value).
  // Its gate cannot pass that key, and the masker comparison alone cannot
  // either: it would also pass a template moving AttestationPolicy from one
  // `{{resolve:...}}` reference to ANOTHER (the desired side arrives
  // resolved, so the two references look alike), recording a policy AWS does
  // not hold. A secret-derived AttestationPolicy therefore refuses a
  // Tags-only update too — fail-closed, with the same --replace hint.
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
  // go-to-k/cdkd#3994: a malformed desired Tags is refused before any call.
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
    // Handle not found for idempotent delete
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
