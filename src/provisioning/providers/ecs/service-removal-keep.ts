import type { UpdateContext } from '../../../types/resource.js';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';
import { shouldRetainResource } from '../../../types/state.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { rethrowIfDeadlineStopped } from '../../../deployment/resource-deadline.js';

/**
 * go-to-k/cdkd#7538: the `LoadBalancers` / `ServiceRegistries` an
 * `AWS::ECS::Service` update holds when a template removes them.
 *
 * A TEMPLATE removal sends nothing: CloudFormation updates the service in
 * place and keeps both attached (real CloudFormation A/B, us-east-1: the
 * target group and the Cloud Map registry stayed on the service). So a record
 * without one says nothing about what AWS held before a failed deploy, and:
 *
 * - a template update diffs the removed key as unchanged (nothing sent);
 * - only a rollback revert (`replayingState`) of a failed deploy that
 *   declared it sends anything for an absent desired side — what AWS held
 *   after the RESTORED record's deploy, read from its `observedProperties`
 *   (`UpdateContext.restoredObservedProperties`, where `readCurrentState`
 *   always emits both, `[]` for none, which detaches);
 * - no snapshot (a record older than the capture), or an unusable / redacted
 *   value: send nothing and say so — `replayingState` alone never licenses
 *   changing the live value;
 * - a `cdkd drift --revert` (`desiredFromAwsReadback`) is left alone: its
 *   desired bag is a readback, where an absent key is AWS holding none.
 *
 * One deliberate departure, as for an API Gateway stage (#7586): an entry
 * whose referent — the target group (or classic load balancer) of a
 * `LoadBalancers` entry, the Cloud Map service of a `ServiceRegistries` one —
 * is a record of this stack that this same deploy DELETES
 * (`UpdateContext.removedInThisDeploy`) is DETACHED: the update sends the
 * list without it. Keeping it would leave the service pointing at a deleted
 * referent (a target group) or fail the referent's delete (a Cloud Map service
 * with registered tasks). Detaching is what the user asked for and what cdkd
 * did before #7538. A referent outside the stack is never in that set, so its
 * entry is kept. An entry the template removed in an EARLIER deploy (neither
 * side declares it; only the record's observed value holds it) is detached
 * the same way when its referent goes now.
 */

/** The two kept keys. */
export const SERVICE_KEPT_ON_REMOVAL = ['LoadBalancers', 'ServiceRegistries'] as const;
type KeptKey = (typeof SERVICE_KEPT_ON_REMOVAL)[number];

/** The `UpdateContext` members a template deploy's referent detach reads. */
export type ServiceRemovedReferents = Pick<
  UpdateContext,
  'removedInThisDeploy' | 'recordObservedProperties'
>;

/** How the update reached `updateService`, read off its `UpdateContext`. */
export interface ServiceKeepContext extends ServiceRemovedReferents {
  readonly replayingState: boolean;
  readonly desiredFromAwsReadback: boolean;
  /**
   * Whether the service runs the ECS rolling controller. Under CODE_DEPLOY /
   * EXTERNAL, UpdateService cannot change the lists, so a removed entry is
   * kept even when its referent goes, as CloudFormation keeps it.
   */
  readonly ecsController: boolean;
  readonly restoredObservedProperties?: Readonly<Record<string, unknown>> | undefined;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isOptionalString = (v: unknown): boolean => v === undefined || typeof v === 'string';
const isOptionalPort = (v: unknown): boolean =>
  v === undefined || (typeof v === 'number' && Number.isInteger(v));

/** Each entry's shape check, per kept key: the CFn members, nothing else. */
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

/** Whether a snapshot value is a list cdkd can send back. */
function usableList(key: KeptKey, value: unknown): value is Array<Record<string, unknown>> {
  return (
    Array.isArray(value) &&
    !isRedactedRecordedValue(value) &&
    value.every((entry) => isPlainObject(entry) && ENTRY_CHECKS[key](entry))
  );
}

/**
 * The stack records an entry points at, as `[resource type, physical id]`:
 * a target group by ARN (the alternate one of a blue/green entry too), a
 * classic load balancer by name, a Cloud Map service by the id ending its ARN.
 */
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

/**
 * `list` without the entries whose referent `removed` deletes from this
 * stack, or `undefined` when nothing goes (or `list` is not a list).
 */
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

/**
 * The desired bag `updateService` diffs against `previousProperties`:
 * `properties` with each kept key it omits set to the list to hold — the
 * previous side's (nothing sent), minus any entry whose referent this deploy
 * deletes, or on a rollback revert the snapshot's.
 *
 * @param warn receives the no-usable-snapshot warning of a rollback revert.
 */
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
      // Removed by an EARLIER deploy: only the record's observed value holds it.
      const observed = ctx.recordObservedProperties?.[key];
      if (removed === undefined || !usableList(key, observed)) continue;
      const kept = withoutRemovedReferents(key, observed, removed);
      if (kept !== undefined) desired[key] = kept;
      continue;
    }
    if (!ctx.replayingState) {
      // A previous list cdkd cannot read back (a redaction, a secret
      // reference) is never filtered and sent: it is kept, nothing sent.
      desired[key] =
        (removed !== undefined &&
          usableList(key, previous) &&
          withoutRemovedReferents(key, previous, removed)) ||
        previous;
      continue;
    }
    const snapshot = ctx.restoredObservedProperties;
    if (snapshot !== undefined) {
      // Left absent: the update's own reset (`[]`) runs.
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

/** What a target group or Cloud Map service delete looks for on the stack's ECS services. */
export type ServiceReferent =
  | { readonly kind: 'target-group'; readonly arn: string }
  | { readonly kind: 'registry'; readonly id: string };

/** A stack ECS service holding a referent only as a kept removal. */
export interface HoldingService {
  readonly logicalId: string;
  readonly physicalId: string;
  readonly key: KeptKey;
  /** Whether an observed entry is one of the referent's (what the detach drops). */
  readonly detached: (entry: unknown) => boolean;
}

/**
 * The surviving `AWS::ECS::Service` records of this stack whose template
 * removed `LoadBalancers` / `ServiceRegistries` in an earlier deploy (the
 * record declares none) while their `observedProperties` show AWS still
 * holding `referent`, which this operation now deletes. A deleted target
 * group raises no refusal (ELB deletes it under the service, which is left
 * pointing at nothing), and a Cloud Map service is refused only while tasks
 * are registered, so the referent's delete detaches these first
 * (`service-referent-detach.ts`). A service whose template still declares the
 * key, one outside the stack, one this operation deletes and one retained
 * (`DeletionPolicy: Retain`) are never in it. Reads state only: no AWS call.
 * Only the SDK route's target group / Cloud Map deletes ask; a classic load
 * balancer, or one routed to Cloud Control, is deleted as CloudFormation
 * deletes it.
 */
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
    // A service the user keeps on its way out of the stack is left as it is.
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

/**
 * Before a target group or Cloud Map service delete: detach the stack's ECS
 * services {@link stackServicesHolding} names, loading the ECS client only
 * when there is one. A failed detach is warned and the delete goes ahead, as
 * CloudFormation's would.
 *
 * @param client the deleting provider's client, whose region the ECS call takes.
 * @returns how many services it detached.
 */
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
