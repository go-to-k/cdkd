import {
  DescribeServicesCommand,
  ECSClient,
  UpdateServiceCommand,
  type LoadBalancer,
  type Service,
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
import {
  rethrowIfDeadlineStopped,
  throwIfDeadlineExpired,
} from '../../../deployment/resource-deadline.js';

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

type ListKey = HoldingService['key'];
type ListEntry = LoadBalancer | ServiceRegistry;
interface SentList {
  list: ListEntry[];
  at: number;
  /** One per referent this run detached from the list. */
  readonly detached: Array<HoldingService['detached']>;
}

/**
 * For a while after an UpdateService, ECS can show the old lists, and can build the next update from
 * them. Either one would bring a detached entry back.
 */
type SentLists = Map<string, Map<ListKey, SentList>>;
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

const without = (list: readonly ListEntry[], detached: SentList['detached']): ListEntry[] =>
  list.filter(
    (entry) =>
      !detached.some((gone) => gone(camelToPascalCaseKeys(entry) as Record<string, unknown>))
  );

const isServiceGone = (error: unknown): boolean =>
  isEcsErrorNamed(error, ['ServiceNotFoundException', 'ServiceNotActiveException']);

const listOf = (service: Service | undefined, key: ListKey): ListEntry[] | undefined =>
  key === 'LoadBalancers' ? service?.loadBalancers : service?.serviceRegistries;

const listInputs = (lists: ReadonlyMap<ListKey, ListEntry[]>) => ({
  ...(lists.has('LoadBalancers') && {
    loadBalancers: lists.get('LoadBalancers') as LoadBalancer[],
  }),
  ...(lists.has('ServiceRegistries') && {
    serviceRegistries: lists.get('ServiceRegistries') as ServiceRegistry[],
  }),
});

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
  const sent: Map<ListKey, SentList> = lastSent?.get(service.physicalId) ?? new Map();
  const recent = (entry: SentList | undefined): ListEntry[] | undefined =>
    entry !== undefined && Date.now() - entry.at < LAST_SENT_TTL_MS ? entry.list : undefined;
  let list = recent(sent.get(service.key));
  if (list === undefined) {
    const live = (
      await client.send(new DescribeServicesCommand({ ...ref, services: [ref.service] }))
    ).services?.[0];
    if (live === undefined || live.status !== 'ACTIVE') return false;
    list = listOf(live, service.key) ?? [];
  }
  const detached = [...(sent.get(service.key)?.detached ?? []), service.detached];
  const kept = without(list, [service.detached]);
  if (kept.length === list.length) return false;
  const update = async (lists: ReadonlyMap<ListKey, ListEntry[]>): Promise<Service | undefined> => {
    throwIfDeadlineExpired();
    return (
      await client.send(
        new UpdateServiceCommand({
          service: ref.service,
          ...(ref.cluster !== undefined && { cluster: ref.cluster }),
          ...listInputs(lists),
        })
      )
    )?.service;
  };
  try {
    const lists = new Map<ListKey, ListEntry[]>([[service.key, kept]]);
    for (const [key, entry] of sent) {
      const other = key === service.key ? undefined : recent(entry);
      if (other !== undefined) lists.set(key, other);
    }
    let answer = await update(lists);
    sent.set(service.key, { list: kept, at: Date.now(), detached });
    lastSent?.set(service.physicalId, sent);

    const cameBack = (): ListKey[] =>
      [...sent].flatMap(([key, entry]) => {
        const answered = listOf(answer, key) ?? [];
        return without(answered, entry.detached).length < answered.length ? [key] : [];
      });
    if (cameBack().length > 0) {
      const again = new Map<ListKey, ListEntry[]>();
      for (const [key, entry] of sent) {
        again.set(key, without(listOf(answer, key) ?? entry.list, entry.detached));
      }
      let failure = '';
      try {
        answer = await update(again);
      } catch (error) {
        rethrowIfDeadlineStopped(error);
        if (isServiceGone(error)) throw error;
        // ECS accepted the detach itself, so the drop is still recorded below.
        failure = ` (sending it again failed: ${error instanceof Error ? error.name : 'unknown error'})`;
      }
      const still = cameBack();
      if (still.length > 0) {
        log.warn(
          `${service.logicalId} (AWS::ECS::Service): ECS still shows a ${still.join(' and a ')} ` +
            `entry that cdkd detached${failure}. Remove it from the service ` +
            `(aws ecs update-service) if it stays there.`
        );
      }
    }
    for (const [key, entry] of sent) {
      const answered = listOf(answer, key);
      if (answered === undefined) continue;
      entry.list = without(answered, entry.detached);
      entry.at = Date.now();
    }
  } catch (error) {
    if (isServiceGone(error)) return false;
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
