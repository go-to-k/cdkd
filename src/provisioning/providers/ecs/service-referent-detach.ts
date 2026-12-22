import {
  DescribeServicesCommand,
  ECSClient,
  UpdateServiceCommand,
  type LoadBalancer,
  type ServiceRegistry,
} from '@aws-sdk/client-ecs';
import { getStackRecords } from '../../../deployment/stack-records-scope.js';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';
import { camelToPascalCaseKeys } from '../agentcore-case-convert.js';
import {
  stackServicesHolding,
  type HoldingService,
  type ServiceReferent,
} from './service-removal-keep.js';
import { isEcsErrorNamed, recordedServiceNames } from './shared.js';
import { throwIfDeadlineExpired } from '../../../deployment/resource-deadline.js';

/**
 * go-to-k/cdkd#7538: an ECS service keeps a target group or Cloud Map service
 * its template removed, as CloudFormation keeps it (service-removal-keep.ts).
 * When a LATER deploy removes the target group or Cloud Map service itself,
 * nothing in the service's template changed, so no service update detaches
 * it, and (measured, us-east-1):
 *
 * - ELB deletes a target group an ECS service still holds, without a refusal,
 *   leaving the service pointing at a target group that no longer exists;
 * - Cloud Map refuses to delete a service while tasks are registered in it
 *   (`ResourceInUse: Service contains registered instances; delete the
 *   instances before deleting the service`), and deletes it otherwise, leaving
 *   the ECS service pointing at nothing.
 *
 * CloudFormation's cleanup does the same: the target group goes, the Cloud Map
 * service stays live outside the stack, and the stack reports success. cdkd
 * before #7538 had detached on the first deploy, so the second one left
 * nothing dangling. So the referent's delete first detaches every ECS service
 * of THIS stack holding it only as a kept removal (`stackServicesHolding`):
 * `UpdateService` with the LIVE list (DescribeServices, so an entry added out
 * of band survives) minus the referent's entries, and drops those entries
 * from the record. Detaches of one service run one at a time, each reading
 * the list the previous one left: two target groups of one service deleted
 * concurrently would otherwise each send the other back. A service outside
 * the stack, one whose template still declares the key, and one already
 * detached (the live list holds no such entry) are never updated.
 *
 * @param region the deleting provider's client region, so the ECS call targets
 *   the same one.
 * @returns how many services it detached.
 */
export async function detachStackServices(
  referent: ServiceReferent,
  region: string | undefined,
  log: { warn(message: string): void }
): Promise<number> {
  const holding = stackServicesHolding(referent);
  if (holding.length === 0) return 0;
  const client = new ECSClient({ ...ambientClientDefaults(), ...(region ? { region } : {}) });
  let detached = 0;
  try {
    for (const service of holding) {
      throwIfDeadlineExpired();
      const sent = await oneAtATime(service.physicalId, () =>
        detachOne(client, service, referent, log)
      );
      if (sent) detached++;
    }
  } finally {
    client.destroy();
  }
  return detached;
}

/** The detaches in flight, per service physical id. */
const detaching = new Map<string, Promise<unknown>>();

/**
 * The lists the last detach of a service left (per operation, per physical id,
 * per key), as its UpdateService answered them, for {@link LAST_SENT_TTL_MS}: a
 * DescribeServices shortly after an UpdateService may still show the old
 * list, and filtering that would send back the entry just detached. Older
 * entries are re-read, so an out-of-band change since is not overwritten.
 */
type SentLists = Map<
  string,
  Map<string, { list: Array<LoadBalancer | ServiceRegistry>; at: number }>
>;
const lastSentByRun = new WeakMap<object, SentLists>();

/** This operation's {@link lastSentByRun} entry (none outside one). */
function lastSentOfRun(): SentLists | undefined {
  const view = getStackRecords();
  if (view === undefined) return undefined;
  const run = view.runKey ?? view;
  let sent = lastSentByRun.get(run);
  if (sent === undefined) {
    sent = new Map();
    lastSentByRun.set(run, sent);
  }
  return sent;
}
const LAST_SENT_TTL_MS = 60_000;

/** Run `fn` after every earlier detach of `key` settled. */
async function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prior = detaching.get(key) ?? Promise.resolve();
  const run = prior.catch(() => undefined).then(fn);
  detaching.set(key, run);
  try {
    return await run;
  } finally {
    if (detaching.get(key) === run) {
      detaching.delete(key);
    }
  }
}

/** Detach one holding service; `false` when there was nothing to send. */
async function detachOne(
  client: ECSClient,
  service: HoldingService,
  referent: ServiceReferent,
  log: { warn(message: string): void }
): Promise<boolean> {
  const names = recordedServiceNames(service.physicalId);
  const ref = {
    service: names.service ?? service.physicalId,
    ...(names.cluster !== undefined && { cluster: names.cluster }),
  };
  const lastSent = lastSentOfRun();
  const cached = lastSent?.get(service.physicalId)?.get(service.key);
  let list =
    cached !== undefined && Date.now() - cached.at < LAST_SENT_TTL_MS ? cached.list : undefined;
  if (list === undefined) {
    const live = (
      await client.send(new DescribeServicesCommand({ ...ref, services: [ref.service] }))
    ).services?.[0];
    // Gone or draining (a delete racing this one): nothing to detach.
    if (live === undefined || live.status !== 'ACTIVE') return false;
    list = (service.key === 'LoadBalancers' ? live.loadBalancers : live.serviceRegistries) ?? [];
  }
  const kept = list.filter(
    (entry) => !service.detached(camelToPascalCaseKeys(entry) as Record<string, unknown>)
  );
  if (kept.length === list.length) return false;
  try {
    throwIfDeadlineExpired();
    const updated = await client.send(
      new UpdateServiceCommand({
        service: ref.service,
        ...(ref.cluster !== undefined && { cluster: ref.cluster }),
        ...(service.key === 'LoadBalancers'
          ? { loadBalancers: kept as LoadBalancer[] }
          : { serviceRegistries: kept as ServiceRegistry[] }),
      })
    );
    const answered =
      service.key === 'LoadBalancers'
        ? updated?.service?.loadBalancers
        : updated?.service?.serviceRegistries;
    if (lastSent !== undefined) {
      const sent = lastSent.get(service.physicalId) ?? new Map();
      sent.set(service.key, { list: answered ?? kept, at: Date.now() });
      lastSent.set(service.physicalId, sent);
    }
  } catch (error) {
    if (isEcsErrorNamed(error, ['ServiceNotFoundException', 'ServiceNotActiveException'])) {
      return false;
    }
    throw error;
  }
  getStackRecords()?.recordObservedEntriesDropped?.(service.logicalId, service.key, (entry) =>
    service.detached(entry)
  );
  log.warn(
    `${service.logicalId} (AWS::ECS::Service): detached its ${service.key} entry so the ` +
      `${referent.kind === 'target-group' ? 'target group' : 'Cloud Map service'} removed ` +
      `from the stack can be deleted (its template had already removed the reference).`
  );
  return true;
}
