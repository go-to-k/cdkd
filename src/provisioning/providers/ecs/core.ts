import type { ECSProvider } from '../ecs-provider.js';
import {
  clusterCreatePreflight,
  taskDefinitionCreatePreflight,
} from './cluster-task-definition.js';
import { serviceCreatePreflight } from './service-create.js';
import {
  ECSClient,
  DescribeTaskDefinitionCommand,
  ListTaskDefinitionsCommand,
} from '@aws-sdk/client-ecs';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../../utils/error-handler.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../../deployment/retryable-errors.js';
import type { DeleteContext } from '../../region-check.js';
import type {
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceUpdateResult,
  CreateContext,
  UpdateContext,
} from '../../../types/resource.js';
import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskedLogSinks,
  type MaskerFn,
} from '../../masked-retry-logger.js';
import { withRemovalDefaults } from '../../update-removal.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';
import {
  isInsideWindow,
  withoutServerErrorRetries,
  type AmbiguousCreateWindow,
} from '../ambiguous-create.js';
import {
  MAX_ORPHAN_LIST_PAGES,
  orphanCommandRegionArg,
  reportPossibleOrphans,
} from '../orphan-report.js';
import {
  taskDefinitionsRegisteredByThisProcess,
  familyOfTaskDefinitionArn,
  isTaskDefinitionMissingError,
  clusterNameOfRef,
  recordedServiceNames,
} from './shared.js';

export function getClient(this: ECSProvider): ECSClient {
  if (!this.ecsClient) {
    this.ecsClient = new ECSClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion ? { region: this.providerRegion } : {}),
    });
  }
  return this.ecsClient;
}

export function getTaskDefinitionCreateClient(this: ECSProvider): ECSClient {
  if (!this.taskDefinitionCreateClient) {
    this.taskDefinitionCreateClient = withoutServerErrorRetries(
      new ECSClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      })
    );
  }
  return this.taskDefinitionCreateClient;
}

/**
 * Detection only: a family is shared, so a revision in the window may be another deploy's.
 * Newest-first listing lets the walk stop at the first older one.
 */
export async function reportPossibleOrphanTaskDefinitions(
  this: ECSProvider,
  logicalId: string,
  family: string,
  window: AmbiguousCreateWindow,
  log: MaskedLogSinks
): Promise<void> {
  const client = this.getClient();
  const aws = pasteableAwsCommand(log.mask);
  const regionArg = await orphanCommandRegionArg(client, aws);
  await reportPossibleOrphans(logicalId, window, log, {
    action: 'RegisterTaskDefinition',
    service: 'ECS',
    listAction: 'ListTaskDefinitions',
    subject: `a revision of task definition family ${log.value(family)}`,
    noun: 'task definition revision(s)',
    list: async () => {
      const ids: string[] = [];
      let nextToken: string | undefined;
      let pages = 0;
      do {
        const page = await client.send(
          new ListTaskDefinitionsCommand({
            familyPrefix: family,
            status: 'ACTIVE',
            sort: 'DESC',
            ...(nextToken && { nextToken }),
          })
        );
        pages++;
        for (const arn of page.taskDefinitionArns ?? []) {
          if (familyOfTaskDefinitionArn(arn) !== family) continue;
          let registeredAt: Date | undefined;
          let active = true;
          try {
            const described = await client.send(
              new DescribeTaskDefinitionCommand({ taskDefinition: arn })
            );
            registeredAt = described.taskDefinition?.registeredAt;
            active = (described.taskDefinition?.status ?? 'ACTIVE') === 'ACTIVE';
          } catch (error) {
            if (isTaskDefinitionMissingError(error)) continue;
            throw error;
          }
          if (registeredAt === undefined || registeredAt.getTime() < window.floorMs) {
            return { ids, truncated: false };
          }
          if (
            active &&
            isInsideWindow(registeredAt, window) &&
            !taskDefinitionsRegisteredByThisProcess.has(arn)
          ) {
            ids.push(arn);
          }
        }
        nextToken = page.nextToken;
      } while (nextToken && pages < MAX_ORPHAN_LIST_PAGES);
      return { ids, truncated: Boolean(nextToken) };
    },
    inspect: (arn) =>
      aws`aws ecs describe-task-definition --task-definition ${arn}${regionArg}`.render(),
    remove: (arn) =>
      aws`aws ecs deregister-task-definition --task-definition ${arn}${regionArg}`.render(),
    removeVerb: 'deregister it',
  });
}

/**
 * AWS error text is withheld from thrown messages (persisted; may name role ARNs). `build` runs
 * twice: keep it side-effect free, pass `error` as `cause`.
 */
export function wrapCaughtError(
  this: ECSProvider,
  mask: MaskerFn,
  error: unknown,
  build: (maskedText: string) => ProvisioningError
): ProvisioningError {
  const failure = describeAwsFailure(error);
  if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
  this.logger.debug(mask(build(mask(failure.detail)).message));
  const wrapped = build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`);
  return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
}

/** Build sinks per call, never cache on the provider: it serves concurrent resources. */
export function operationSinks(
  this: ECSProvider,
  context: CreateContext | UpdateContext | undefined,
  pairs: ReadonlyArray<readonly [raw: unknown, name: string | undefined]>
): MaskedLogSinks {
  return withDerivedNameMasks(
    this.logger,
    createMaskedLogSinks(this.logger, context?.maskSecrets),
    pairs
  );
}

export function createPreflight(
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): void {
  switch (resourceType) {
    case 'AWS::ECS::Cluster':
      clusterCreatePreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::ECS::TaskDefinition':
      taskDefinitionCreatePreflight(logicalId, resourceType, properties, context);
      return;
    case 'AWS::ECS::Service':
      serviceCreatePreflight(logicalId, resourceType, properties, context);
      return;
    default:
      return;
  }
}

export async function create(
  this: ECSProvider,
  logicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  context?: CreateContext
): Promise<ResourceCreateResult> {
  switch (resourceType) {
    case 'AWS::ECS::Cluster':
      return this.createCluster(
        logicalId,
        resourceType,
        properties,
        this.operationSinks(context, [
          [properties['ClusterName'], properties['ClusterName'] as string | undefined],
        ])
      );
    case 'AWS::ECS::TaskDefinition':
      return this.createTaskDefinition(
        logicalId,
        resourceType,
        properties,
        this.operationSinks(context, [
          [properties['Family'], properties['Family'] as string | undefined],
        ])
      );
    case 'AWS::ECS::Service':
      return this.createService(
        logicalId,
        resourceType,
        properties,
        this.operationSinks(context, [
          [properties['ServiceName'], properties['ServiceName'] as string | undefined],
          [properties['Cluster'], clusterNameOfRef(properties['Cluster'])],
        ]),
        context?.replayingState === true
      );
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId
      );
  }
}

export async function update(
  this: ECSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  previousProperties: Record<string, unknown>,
  context?: UpdateContext
): Promise<ResourceUpdateResult> {
  properties = withRemovalDefaults(
    this.removalDefaults,
    resourceType,
    properties,
    previousProperties,
    context
  );
  switch (resourceType) {
    case 'AWS::ECS::Cluster':
      return this.updateCluster(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        this.operationSinks(context, [
          [properties['ClusterName'], physicalId],
          [previousProperties['ClusterName'], physicalId],
        ]),
        context?.replayingState === true,
        context?.restoredObservedProperties,
        context?.desiredFromAwsReadback === true
      );
    case 'AWS::ECS::TaskDefinition':
      return this.updateTaskDefinition(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        this.operationSinks(context, [
          [properties['Family'], familyOfTaskDefinitionArn(physicalId)],
          [previousProperties['Family'], familyOfTaskDefinitionArn(physicalId)],
        ]),
        context?.maskSecrets
      );
    case 'AWS::ECS::Service': {
      const { service: recordedService, cluster: recordedCluster } =
        recordedServiceNames(physicalId);
      return this.updateService(
        logicalId,
        physicalId,
        resourceType,
        properties,
        previousProperties,
        this.operationSinks(context, [
          [properties['ServiceName'], recordedService],
          [previousProperties['ServiceName'], recordedService],
          [properties['Cluster'], recordedCluster],
          [previousProperties['Cluster'], recordedCluster],
          [properties['Cluster'], clusterNameOfRef(properties['Cluster'])],
        ]),
        context?.desiredFromAwsReadback === true,
        context?.replayingState === true,
        context?.restoredObservedProperties,
        {
          removedInThisDeploy: context?.removedInThisDeploy,
          recordObservedProperties: context?.recordObservedProperties,
        },
        context?.declaredSetProperties === undefined &&
          context?.declaredEmptyProperties === undefined
          ? undefined
          : new Set([
              ...(context.declaredSetProperties ?? []),
              ...(context.declaredEmptyProperties ?? []),
            ])
      );
    }
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function deleteImpl(
  this: ECSProvider,
  logicalId: string,
  physicalId: string,
  resourceType: string,
  properties?: Record<string, unknown>,
  context?: DeleteContext
): Promise<void | ResourceDeleteResult> {
  switch (resourceType) {
    case 'AWS::ECS::Cluster':
      return this.deleteCluster(logicalId, physicalId, resourceType, context);
    case 'AWS::ECS::TaskDefinition':
      return this.deleteTaskDefinition(logicalId, physicalId, resourceType, context);
    case 'AWS::ECS::Service':
      return this.deleteService(logicalId, physicalId, resourceType, properties, context);
    default:
      throw new ProvisioningError(
        `Unsupported resource type: ${resourceType}`,
        resourceType,
        logicalId,
        physicalId
      );
  }
}

export async function getAttribute(
  this: ECSProvider,
  physicalId: string,
  resourceType: string,
  attributeName: string
): Promise<unknown> {
  switch (resourceType) {
    case 'AWS::ECS::Cluster':
      return this.getClusterAttribute(physicalId, attributeName);
    case 'AWS::ECS::TaskDefinition':
      return this.getTaskDefinitionAttribute(physicalId, attributeName);
    case 'AWS::ECS::Service':
      return this.getServiceAttribute(physicalId, attributeName);
    default:
      return undefined;
  }
}
