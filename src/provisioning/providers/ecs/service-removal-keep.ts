import type { UpdateContext } from '../../../types/resource.js';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';
import { shouldRetainResource } from '../../../types/state.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { rethrowIfDeadlineStopped } from '../../../deployment/resource-deadline.js';

/**
 * A template removal keeps these attached, as in CloudFormation, unless this deploy deletes the
 * entry's referent. A rollback revert may still detach them.
 */

export const SERVICE_KEPT_ON_REMOVAL = ['LoadBalancers', 'ServiceRegistries'] as const;
type KeptKey = (typeof SERVICE_KEPT_ON_REMOVAL)[number];

export type ServiceRemovedReferents = Pick<
  UpdateContext,
  'removedInThisDeploy' | 'recordObservedProperties'
>;

export interface ServiceKeepContext extends ServiceRemovedReferents {
  readonly replayingState: boolean;
  readonly desiredFromAwsReadback: boolean;
  /** Under CODE_DEPLOY / EXTERNAL controllers, UpdateService cannot change these lists. */
  readonly ecsController: boolean;
  readonly restoredObservedProperties?: Readonly<Record<string, unknown>> | undefined;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isOptionalString = (v: unknown): boolean => v === undefined || typeof v === 'string';
const isOptionalPort = (v: unknown): boolean =>
  v === undefined || (typeof v === 'number' && Number.isInteger(v));

const ENTRY_CHECKS: Readonly<Record<KeptKey, (entry: Record<string, unknown>) => boolean>> = {
  LoadBalancers: (e) =>
    Object.keys(e).every((k) =>
      [
        'ContainerName',
        'ContainerPort',
        'LoadBalancerName',
        'TargetGroupArn',
        'AdvancedConfiguration',
      ].includes(k)
    ) &&
    isOptionalString(e['ContainerName']) &&
    isOptionalPort(e['ContainerPort']) &&
    isOptionalString(e['LoadBalancerName']) &&
    isOptionalString(e['TargetGroupArn']) &&
    (e['AdvancedConfiguration'] === undefined || isPlainObject(e['AdvancedConfiguration'])),
  ServiceRegistries: (e) =>
    Object.keys(e).every((k) =>
      ['ContainerName', 'ContainerPort', 'Port', 'RegistryArn'].includes(k)
    ) &&
    isOptionalString(e['ContainerName']) &&
    isOptionalPort(e['ContainerPort']) &&
    isOptionalPort(e['Port']) &&
    typeof e['RegistryArn'] === 'string',
};

function usableList(key: KeptKey, value: unknown): value is Array<Record<string, unknown>> {
  return (
    Array.isArray(value) &&
    !isRedactedRecordedValue(value) &&
    value.every((entry) => isPlainObject(entry) && ENTRY_CHECKS[key](entry))
  );
}

export function entryReferents(
  key: KeptKey,
  entry: Readonly<Record<string, unknown>>
): Array<readonly [string, string]> {
  const out: Array<readonly [string, string]> = [];
  if (key === 'ServiceRegistries') {
    const arn = entry['RegistryArn'];
    if (typeof arn === 'string' && arn.includes('/')) {
      out.push(['AWS::ServiceDiscovery::Service', arn.slice(arn.lastIndexOf('/') + 1)]);
    }
    return out;
  }
  const tg = entry['TargetGroupArn'];
  if (typeof tg === 'string') out.push(['AWS::ElasticLoadBalancingV2::TargetGroup', tg]);
  const alt = isPlainObject(entry['AdvancedConfiguration'])
    ? entry['AdvancedConfiguration']['AlternateTargetGroupArn']
    : undefined;
  if (typeof alt === 'string') out.push(['AWS::ElasticLoadBalancingV2::TargetGroup', alt]);
  const clb = entry['LoadBalancerName'];
  if (typeof clb === 'string') out.push(['AWS::ElasticLoadBalancing::LoadBalancer', clb]);
  return out;
}

function withoutRemovedReferents(
  key: KeptKey,
  list: unknown,
  removed: NonNullable<UpdateContext['removedInThisDeploy']>
): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(list)) return undefined;
  const kept = list.filter(
    (entry) =>
      !isPlainObject(entry) ||
      !entryReferents(key, entry).some(([type, id]) => removed(type, id) !== undefined)
  ) as Array<Record<string, unknown>>;
  return kept.length === list.length ? undefined : kept;
}

export function withKeptServiceRemovals(
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  ctx: ServiceKeepContext,
  logicalId: string,
  warn: (message: string) => void
): Record<string, unknown> {
  const desired: Record<string, unknown> = { ...properties };
  if (ctx.desiredFromAwsReadback) return desired;
  const removed = ctx.replayingState || !ctx.ecsController ? undefined : ctx.removedInThisDeploy;
  for (const key of SERVICE_KEPT_ON_REMOVAL) {
    if (desired[key] !== undefined) continue;
    const previous = previousProperties[key];
    if (previous === undefined) {
      const observed = ctx.recordObservedProperties?.[key];
      if (removed === undefined || !usableList(key, observed)) continue;
      const kept = withoutRemovedReferents(key, observed, removed);
      if (kept !== undefined) desired[key] = kept;
      continue;
    }
    if (!ctx.replayingState) {
      desired[key] =
        (removed !== undefined &&
          usableList(key, previous) &&
          withoutRemovedReferents(key, previous, removed)) ||
        previous;
      continue;
    }
    const snapshot = ctx.restoredObservedProperties;
    if (snapshot !== undefined) {
      if (!Object.hasOwn(snapshot, key)) continue;
      const observed = snapshot[key];
      if (usableList(key, observed)) {
        desired[key] = observed;
        continue;
      }
    }
    warn(
      `ECS service ${logicalId}: the restored template declares no ${key} and cdkd recorded no ` +
        `usable pre-deploy reading of it, so the ${key} the failed deploy applied stays. ` +
        `Declare ${key} to set it.`
    );
    desired[key] = previous;
  }
  return desired;
}

export type ServiceReferent =
  | { readonly kind: 'target-group'; readonly arn: string }
  | { readonly kind: 'registry'; readonly id: string };

export interface HoldingService {
  readonly logicalId: string;
  readonly physicalId: string;
  readonly key: KeptKey;
  readonly detached: (entry: unknown) => boolean;
}

export function stackServicesHolding(referent: ServiceReferent): HoldingService[] {
  const view = getStackRecords();
  if (view === undefined) return [];
  const [key, type, id]: [KeptKey, string, string] =
    referent.kind === 'target-group'
      ? ['LoadBalancers', 'AWS::ElasticLoadBalancingV2::TargetGroup', referent.arn]
      : ['ServiceRegistries', 'AWS::ServiceDiscovery::Service', referent.id];
  const holding: HoldingService[] = [];
  for (const [logicalId, record] of view.survivors()) {
    if (record.resourceType !== 'AWS::ECS::Service') continue;
    if (shouldRetainResource(record.deletionPolicy)) continue;
    if (record.properties?.[key] !== undefined) continue;
    const observed = record.observedProperties?.[key];
    if (!usableList(key, observed)) continue;
    const detached = (entry: unknown): boolean =>
      isPlainObject(entry) && entryReferents(key, entry).some(([t, i]) => t === type && i === id);
    if (!observed.some(detached)) continue;
    holding.push({ logicalId, physicalId: record.physicalId, key, detached });
  }
  return holding;
}

export async function detachKeptServiceHolders(
  referent: ServiceReferent,
  client: { config: { region: () => Promise<string> } },
  log: { warn(message: string): void }
): Promise<number> {
  if (stackServicesHolding(referent).length === 0) return 0;
  try {
    const { detachStackServices } = await import('./service-referent-detach.js');
    return await detachStackServices(referent, await client.config.region(), log);
  } catch (error) {
    // go-to-k/cdkd#8837: a deadline stop ends the delete, never a warning
    // the delete goes on after.
    rethrowIfDeadlineStopped(error);
    log.warn(
      `Could not detach the ECS service still holding the ` +
        `${referent.kind === 'target-group' ? 'target group' : 'Cloud Map service'} before ` +
        `deleting it: ${error instanceof Error ? error.name : 'unknown error'}. Remove it from ` +
        `the service (aws ecs update-service) if the delete leaves it pointing at nothing.`
    );
    return 0;
  }
}
