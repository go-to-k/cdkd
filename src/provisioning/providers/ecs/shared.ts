import type { Deployment, Service, Tag, ThresholdConfiguration } from '@aws-sdk/client-ecs';
import { markNotGone } from '../../not-gone.js';
import type { CfnTagEntry } from '../../tag-list.js';
import { readConfigString } from '../../config-shape.js';
import { AmbiguousCreateLatch, RecentIdSet } from '../ambiguous-create.js';
import { deadlineSleep } from '../../../deployment/resource-deadline.js';

/**
 * RegisterTaskDefinition has no idempotency token: a replay can leave an extra ACTIVE revision no
 * state records.
 */
export const registerTaskDefinitionLatch = new AmbiguousCreateLatch('ecs:RegisterTaskDefinition');

export const taskDefinitionsRegisteredByThisProcess = new RecentIdSet();

export function resetTaskDefinitionCreateRetryStateForTests(): void {
  registerTaskDefinitionLatch.resetForTests();
  taskDefinitionsRegisteredByThisProcess.resetForTests();
}

export function familyOfTaskDefinitionArn(arn: string): string | undefined {
  return /:task-definition\/(.+):\d+$/.exec(arn)?.[1];
}

export function convertTags(tags: CfnTagEntry[]): Tag[] | undefined {
  if (tags.length === 0) return undefined;
  return tags.map((t) => ({ key: t.Key, value: t.Value }));
}

/** HookDetails inner keys are user data and must not be case-flipped. */
export const DEPLOYMENT_CONFIG_PRESERVE_KEYS: ReadonlySet<string> = new Set(['HookDetails']);

export const DEPLOYMENT_CONFIG_PRESERVE_KEYS_CAMEL: ReadonlySet<string> = new Set(['hookDetails']);

/** ServiceConnect LogConfiguration.Options keys are user data and must not be case-flipped. */
export const SERVICE_CONNECT_PRESERVE_KEYS: ReadonlySet<string> = new Set(['Options']);

/**
 * Send these defaults only when a declared member is removed: CloudFormation keeps out-of-band
 * values otherwise.
 */

export const CIRCUIT_BREAKER_RESET_ON_HEALTHY_TASK_DEFAULT = true;

/** AWS's bake time for a rolling service, and for a blue/green, linear or canary one. */
export const ROLLING_BAKE_TIME_DEFAULT = 0;
export const PROGRESSIVE_BAKE_TIME_DEFAULT = 15;

/**
 * `DeploymentCircuitBreaker.ThresholdConfiguration`'s AWS default. Provenance
 * and the send-only-on-removal rule: see the shared note above.
 *
 * FROZEN, and spread into a fresh object at the use site rather than handed
 * over by reference. `ECSProvider` is a singleton serving concurrent
 * resources, so a module-level object reaching the SDK input directly would be
 * one shared mutable value across every in-flight `UpdateService` — a
 * middleware or a future normalization step mutating it would corrupt every
 * other caller. The two halves guard different failures and BOTH are pinned by
 * unit arms: the copy means no caller can ever reach this object, and the
 * freeze means a caller that somehow does fails LOUDLY instead of silently
 * poisoning every later update.
 *
 * @internal EXPORTED for tests only (issue #1861). Every production consumer
 * is in this file. The export exists because the freeze is otherwise
 * UNOBSERVABLE from a test: the resolver hands out a copy by design, so the
 * payload a test can reach is never this object, and dropping `Object.freeze`
 * left the whole suite green. Asserting it through a source grep was the
 * alternative and is the weaker fence this repo has retired elsewhere.
 */
export const CIRCUIT_BREAKER_THRESHOLD_CONFIGURATION_DEFAULT: Readonly<ThresholdConfiguration> =
  Object.freeze({
    type: 'BOUNDED_PERCENT',
    value: 50,
  });

export function isPlainCfnObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Length check needed: `[].every` is true, and an empty failure list is no answer. */
export function describeListedNothingGone(
  failures: Array<{ reason?: string }> | undefined
): boolean {
  return (failures ?? []).length > 0 && failures!.every((f) => f.reason === 'MISSING');
}

/**
 * ECS reports a missing revision as a ClientException with this message; other ClientExceptions
 * are not "deleted".
 */
export function isTaskDefinitionMissingError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === 'ClientException' &&
    /unable to describe task definition/i.test(err.message)
  );
}

/**
 * A deregistered task definition stays describable as INACTIVE indefinitely, so that counts as
 * gone.
 */
export function isDeregisteredTaskDefinitionStatus(status: string | undefined): boolean {
  return status === 'INACTIVE' || status === 'DELETE_IN_PROGRESS';
}

export function clusterNameFromServiceArn(arn: string): string | undefined {
  const segments = serviceArnResourceSegments(arn);
  if (segments === undefined) return undefined;
  return segments.length >= 3 ? segments[1] : undefined;
}

export function serviceNameFromServiceArn(arn: string): string | undefined {
  const segments = serviceArnResourceSegments(arn);
  if (segments === undefined || segments.length < 2) return undefined;
  return segments[segments.length - 1] || undefined;
}

export function serviceArnResourceSegments(arn: string): string[] | undefined {
  const resource = arn.split(':').slice(5).join(':');
  if (!resource) return undefined;
  const segments = resource.split('/');
  return segments[0] === 'service' ? segments : undefined;
}

export function clusterNameOfRef(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const marker = ':cluster/';
  const at = value.startsWith('arn:') ? value.indexOf(marker) : -1;
  return at >= 0 ? value.slice(at + marker.length) || undefined : value;
}

export function recordedServiceNames(physicalId: string): {
  service: string | undefined;
  cluster: string | undefined;
} {
  const sep = physicalId.indexOf('|');
  if (sep >= 0) {
    return {
      service: physicalId.substring(sep + 1) || undefined,
      cluster: clusterNameOfRef(physicalId.substring(0, sep)),
    };
  }
  if (!physicalId.startsWith('arn:')) {
    return { service: physicalId || undefined, cluster: undefined };
  }
  return {
    service: serviceNameFromServiceArn(physicalId),
    cluster: clusterNameFromServiceArn(physicalId),
  };
}

export function isEcsErrorNamed(error: unknown, names: readonly string[]): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && names.includes(name);
}

export const settleRolloutDelays = {
  sleep: (ms: number) => deadlineSleep(ms),
};

export const serviceInactiveWait = {
  sleep: (ms: number) => deadlineSleep(ms),
  now: () => Date.now(),
};

export interface RequestedRollout {
  deploymentId?: string | undefined;
  taskDefinition?: string | undefined;
  createdAt?: Date | undefined;
}

export function requestedRolloutOf(service: Service | undefined): RequestedRollout | undefined {
  if (!service) return undefined;
  const primary = service.deployments?.find((d) => d.status === 'PRIMARY');
  const deploymentId = typeof primary?.id === 'string' && primary.id ? primary.id : undefined;
  const taskDefinitionRaw = primary?.taskDefinition ?? service.taskDefinition;
  const taskDefinition =
    typeof taskDefinitionRaw === 'string' && taskDefinitionRaw ? taskDefinitionRaw : undefined;
  if (deploymentId === undefined && taskDefinition === undefined) return undefined;
  const createdAt = primary?.createdAt;
  return { deploymentId, taskDefinition, ...(createdAt instanceof Date && { createdAt }) };
}

export function failedRequestedDeployment(
  requested: RequestedRollout | undefined,
  deployments: readonly Deployment[] | undefined
): Deployment | undefined {
  if (!Array.isArray(deployments)) return undefined;
  const target =
    requested?.deploymentId !== undefined
      ? deployments.find((d) => d?.id === requested.deploymentId)
      : deployments.find((d) => d?.status === 'PRIMARY');
  return target?.rolloutState === 'FAILED' ? target : undefined;
}

/**
 * Never put the task definition family in a message: it can be secret-derived and too short to
 * mask.
 */
export function taskDefinitionRevision(arn: string | undefined): string | undefined {
  const match = typeof arn === 'string' ? /:task-definition\/[^:]+:(\d+)$/.exec(arn) : null;
  return match ? match[1] : undefined;
}

export function describeRollout(rollout: {
  id?: string | undefined;
  taskDefinition?: string | undefined;
}): string {
  const revision = taskDefinitionRevision(rollout.taskDefinition);
  const id =
    typeof rollout.id === 'string' && /^ecs-svc\/\d+$/.test(rollout.id) ? rollout.id : undefined;
  if (id && revision) return `deployment ${id} (task definition revision ${revision})`;
  if (id) return `deployment ${id}`;
  if (revision) return `task definition revision ${revision}`;
  return 'another deployment';
}

export class EcsCircuitBreakerVerdict extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EcsCircuitBreakerVerdict';
  }
}

const servicesAtVerdict = new WeakMap<EcsCircuitBreakerVerdict, Service>();

/** Kept off the error: its events quote ARNs, and an error can be printed whole. */
export function noteServiceAtVerdict(
  verdict: EcsCircuitBreakerVerdict,
  service: Service | undefined
): EcsCircuitBreakerVerdict {
  if (service !== undefined) servicesAtVerdict.set(verdict, service);
  return verdict;
}

export function serviceAtVerdict(verdict: EcsCircuitBreakerVerdict): Service | undefined {
  return servicesAtVerdict.get(verdict);
}

export class EcsRolloutIncompleteError extends Error {
  constructor() {
    super(
      'ECS never completed its rollout, which usually means its tasks keep stopping or fail their health checks'
    );
    this.name = 'EcsRolloutIncompleteError';
  }
}

/** The least time a rollout gets to complete once the service is stable. */
export const ROLLOUT_GRACE_MS = 120_000;

/** ECS holds such a healthy rollout IN_PROGRESS for a bake time that can exceed any wait. */
export function rolloutBakes(service: Service | undefined): boolean {
  const config = service?.deploymentConfiguration;
  return (
    config?.alarms?.enable === true ||
    (config?.bakeTimeInMinutes ?? 0) > 0 ||
    (config?.strategy !== undefined && config.strategy !== 'ROLLING')
  );
}

export const DRAIN_WAIT_MS = 600_000;

export function wrapBreakerFailedError(
  failed: Deployment,
  service: Service | undefined
): EcsCircuitBreakerVerdict {
  return noteServiceAtVerdict(
    new EcsCircuitBreakerVerdict(
      `its deployment circuit breaker failed the rollout of ${describeRollout(failed)} (deployment FAILED). The new tasks failed to start or failed their health checks`
    ),
    service
  );
}

/**
 * CODE_DEPLOY / EXTERNAL never settle, and a wait timeout on create deletes a healthy service;
 * unreadable values must skip the wait too.
 */
export function controllerSkipsWait(properties: Record<string, unknown>): string | undefined {
  let type: string;
  try {
    type = readConfigString(
      properties['DeploymentController'],
      'Type',
      'ECS',
      'DeploymentController'
    );
  } catch {
    return 'its DeploymentController could not be read';
  }
  if (type === 'ECS') return undefined;
  if (type === 'CODE_DEPLOY' || type === 'EXTERNAL') {
    return `its DeploymentController is ${type}, which ECS does not settle`;
  }
  return 'its DeploymentController type is not one cdkd can settle';
}

/**
 * A circuit-breaker rollback ends COMPLETED on another deployment, which ServicesStable accepts,
 * so compare identity.
 */
export function rolloutSupersededBy(
  requested: RequestedRollout | undefined,
  settled: Deployment | undefined
): string | undefined {
  if (!requested || !settled) return undefined;
  if (requested.deploymentId !== undefined && typeof settled.id === 'string' && settled.id) {
    return settled.id === requested.deploymentId ? undefined : describeRollout(settled);
  }
  if (
    requested.taskDefinition !== undefined &&
    typeof settled.taskDefinition === 'string' &&
    settled.taskDefinition
  ) {
    return settled.taskDefinition === requested.taskDefinition
      ? undefined
      : describeRollout(settled);
  }
  return undefined;
}

/**
 * Delete classifiers read NotFound as already deleted; here it is another object's, so mark it not
 * gone.
 */
export function markNotGoneOnNotFoundClass<E extends Error>(error: unknown, wrapped: E): E {
  return error instanceof Error && error.name.includes('NotFound') ? markNotGone(wrapped) : wrapped;
}

/** Filters.AccessTypes is unordered: sort for the change gate only, never in the value sent. */
export function gatewayConnectorsGateKey(value: unknown): string {
  if (!Array.isArray(value)) return JSON.stringify(value ?? null);
  return JSON.stringify(
    value.map((connector: unknown) => {
      if (typeof connector !== 'object' || connector === null || Array.isArray(connector)) {
        return connector;
      }
      const filters = (connector as Record<string, unknown>)['Filters'];
      if (typeof filters !== 'object' || filters === null || Array.isArray(filters)) {
        return connector;
      }
      const accessTypes = (filters as Record<string, unknown>)['AccessTypes'];
      if (!Array.isArray(accessTypes)) return connector;
      return {
        ...(connector as Record<string, unknown>),
        Filters: {
          ...(filters as Record<string, unknown>),
          AccessTypes: accessTypes.map((v) => JSON.stringify(v) ?? 'undefined').sort(),
        },
      };
    })
  );
}

/**
 * ECS treats an omitted Weight / Base as 0 and ignores order; an absent desired strategy sends
 * nothing.
 */
export function capacityProviderStrategyChanged(desired: unknown, live: unknown): boolean {
  if (desired == null) return false;
  if (live == null && Array.isArray(desired) && desired.length === 0) return false;
  return capacityProviderStrategyKey(desired) !== capacityProviderStrategyKey(live);
}

function capacityProviderStrategyKey(value: unknown): string {
  if (!Array.isArray(value)) return JSON.stringify(value ?? null);
  return JSON.stringify(
    value
      .map((item: unknown) =>
        isPlainCfnObject(item)
          ? JSON.stringify([
              item['CapacityProvider'] ?? null,
              strategyCount(item['Weight']),
              strategyCount(item['Base']),
            ])
          : (JSON.stringify(item) ?? 'undefined')
      )
      .sort()
  );
}

function strategyCount(value: unknown): unknown {
  if (value == null) return 0;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return value;
}
