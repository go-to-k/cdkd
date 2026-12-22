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
 * ELB deletes a target group still in use; Cloud Map refuses one with instances. Detach first,
 * only this stack's services holding it as a kept removal.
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

const detaching = new Map<string, Promise<unknown>>();

/**
 * DescribeServices may still show the old list right after UpdateService; filtering it would send
 * a detached entry back.
 */
type SentLists = Map<
  string,
  Map<string, { list: Array<LoadBalancer | ServiceRegistry>; at: number }>
>;
const lastSentByRun = new WeakMap<object, SentLists>();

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

/** Serialize detaches per service: concurrent ones would each send the other's removed entry back. */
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
