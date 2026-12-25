import type {
  ListTargetsCommandOutput,
  RegisterTargetsCommandOutput,
  VPCLatticeClient,
} from '@aws-sdk/client-vpc-lattice';
import { isIPv6 } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { throwIfDeadlineExpired } from '../../deployment/resource-deadline.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { isPlainObject } from '../cc-patch-model.js';
import { startInterruptWatch } from '../interrupt-watch.js';
import { isMarkedNotGone, markNotGone } from '../not-gone.js';
import { halfTimeoutWaitCapMs } from '../resource-timeout-registry.js';
import { readsStatusAgain } from '../status-read-again.js';
import { sleepUnlessInterrupted } from './handler-settle.js';
import type { UnappliedPath } from './unapplied-update.js';

const TARGET_GROUP_TYPE = 'AWS::VpcLattice::TargetGroup';
const LATTICE_TARGETS_KEY = 'Targets';
const REGISTER_BATCH = 100;
const DRAIN_WAIT_MS = 5 * 60_000;
const DRAIN_POLL_MS = 3_000;

type Model = Readonly<Record<string, unknown>>;
interface Target {
  id: string;
  port?: number;
}
interface Group {
  physicalId: string;
  region: () => Promise<string | undefined>;
  debug: (message: string) => void;
  /** Told why AWS refused to register a target. */
  warn?: (message: string) => void;
  notRead?: (error: unknown) => void;
}

const keyOf = ({ id, port }: { id?: string | undefined; port?: number | undefined }): string =>
  JSON.stringify([isIPv6(id ?? '') ? new URL(`http://[${id}]`).hostname : id, port ?? null]);

/** A target without a port takes the port of its group. */
function targetsOf(model: Model): Target[] {
  const list = model[LATTICE_TARGETS_KEY];
  const config = model['Config'];
  const groupPort = isPlainObject(config) ? config['Port'] : undefined;
  return (Array.isArray(list) ? list : []).filter(isPlainObject).flatMap((entry) => {
    const port = entry['Port'] ?? groupPort;
    if (typeof entry['Id'] !== 'string') return [];
    return [{ id: entry['Id'], ...(port !== undefined && { port: Number(port) }) }];
  });
}

/**
 * The ids of the targets `model` lists beside every one of `baseline`. None when one of those is
 * missing: a revert then sends the whole list, so the drift must show all of it.
 */
export function targetIdsBeyond(model: Model, baseline: Model): string[] {
  const live = new Set(targetsOf(model).map(keyOf));
  const recorded = new Set(targetsOf(baseline).map(keyOf));
  if ([...recorded].some((key) => !live.has(key))) return [];
  const extra = targetsOf(model).filter((target) => !recorded.has(keyOf(target)));
  return [...new Set(extra.map(({ id }) => id))];
}

/**
 * The model without the targets AWS is still draining: Cloud Control lists a deregistered target
 * until its connections are closed.
 */
export async function withoutDrainingTargets(
  resourceType: string,
  model: Record<string, unknown>,
  group: Group
): Promise<Record<string, unknown>> {
  if (resourceType !== TARGET_GROUP_TYPE || targetsOf(model).length === 0) return model;
  try {
    return await withClient(group, async (client) =>
      withoutTargets(model, (await targetStates(client, group.physicalId)).draining)
    );
  } catch (error) {
    group.debug(
      `Could not read the target states of a target group: ${describeAwsFailure(error).detail}`
    );
    group.notRead?.(error);
    return model;
  }
}

function changesTargets(resourceType: string, previous: Model, desired: Model): boolean {
  return (
    resourceType === TARGET_GROUP_TYPE &&
    Array.isArray(desired[LATTICE_TARGETS_KEY]) &&
    !isDeepStrictEqual(previous[LATTICE_TARGETS_KEY], desired[LATTICE_TARGETS_KEY])
  );
}

/**
 * `live` and `unapplied` judged by the target states. Cloud Control takes a draining target for a
 * registered one and does not register it again, so this does.
 */
export async function settleLatticeTargets(
  resourceType: string,
  sides: { previous: Model; desired: Model },
  read: { live: Record<string, unknown>; unapplied: UnappliedPath[] },
  group: Group
): Promise<{ live: Record<string, unknown>; unapplied: UnappliedPath[] }> {
  const { previous, desired } = sides;
  if (!changesTargets(resourceType, previous, desired)) return read;
  const inGroup = (side: Model): Model => ({
    Config: read.live['Config'],
    Targets: side['Targets'],
  });
  const wanted = targetsOf(inGroup(desired));
  const wantedKeys = new Set(wanted.map(keyOf));
  try {
    return await withClient(group, async (client) => {
      const { draining, registered } = await targetStates(client, group.physicalId);
      const again = wanted.filter((target) => !registered.has(keyOf(target)));
      const refused = await registerTargets(client, group, again);
      const kept = targetsOf(inGroup(previous)).some(
        (target) => !wantedKeys.has(keyOf(target)) && registered.has(keyOf(target))
      );
      const gone = new Set([...draining].filter((key) => refused || !wantedKeys.has(key)));
      const others = read.unapplied.filter((path) => path[0] !== LATTICE_TARGETS_KEY);
      return {
        live: withoutTargets(read.live, gone),
        unapplied: refused || kept ? [...others, [LATTICE_TARGETS_KEY]] : others,
      };
    });
  } catch (error) {
    const reason = describeAwsFailure(error).detail;
    const before = new Set(targetsOf(inGroup(previous)).map(keyOf));
    // Cloud Control lists a draining target it did not register, so an added one is not proven.
    if (
      wanted.every((target) => before.has(keyOf(target))) ||
      read.unapplied.some((path) => path[0] === LATTICE_TARGETS_KEY)
    ) {
      group.debug(`Could not read the target states of a target group: ${reason}`);
      return read;
    }
    group.warn?.(`Could not confirm that VPC Lattice registered the added targets: ${reason}`);
    return { ...read, unapplied: [...read.unapplied, [LATTICE_TARGETS_KEY]] };
  }
}

/**
 * Waits until no target drains. Cloud Control's delete of a group with a draining target is
 * refused, or stays in progress although the group could be deleted.
 */
export async function awaitTargetsDrained(
  resourceType: string,
  logicalId: string,
  group: Group & { info: (message: string) => void },
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  if (resourceType !== TARGET_GROUP_TYPE) return;
  const unread = (error: unknown): void =>
    group.debug(
      `Could not read the target states of a target group: ${describeAwsFailure(error).detail}`
    );
  let region: string | undefined;
  try {
    region = await group.region();
  } catch (error) {
    return unread(error);
  }
  const what = safeMsg`Waiting for the targets of ${logicalId} to drain`;
  const watch = startInterruptWatch(what);
  try {
    await withClient({ ...group, region: () => Promise.resolve(region) }, async (client) => {
      const capMs = halfTimeoutWaitCapMs(resourceType, DRAIN_WAIT_MS);
      const end = Date.now() + capMs;
      let seen = false;
      do {
        throwIfDeadlineExpired();
        try {
          const { draining } = await targetStates(client, group.physicalId);
          if (seen && watch.isInterrupted()) throw markNotGone(watch.onInterrupted());
          if (draining.size === 0) return;
          if (!seen) group.info(`${what} before its delete; this usually takes a minute`);
          seen = true;
        } catch (error) {
          if (isMarkedNotGone(error)) throw error;
          if (seen && watch.isInterrupted()) throw markNotGone(watch.onInterrupted());
          if (!readsStatusAgain(error, group, what)) return unread(error);
        }
        if (!(await sleepUnlessInterrupted(sleep, DRAIN_POLL_MS, watch))) {
          throw markNotGone(watch.onInterrupted());
        }
      } while (Date.now() < end);
      throw markNonRetryable(
        markNotGone(
          new ProvisioningError(
            safeMsg`${logicalId} was not deleted: ${seen ? 'VPC Lattice is still draining its targets' : 'cdkd could not read whether its targets are draining'} after ${Math.round(capMs / 1000)}s. Run the command again later.`,
            resourceType,
            logicalId,
            group.physicalId
          )
        )
      );
    });
  } finally {
    watch.dispose();
  }
}

async function registerTargets(
  client: VPCLatticeClient,
  { physicalId, debug, warn }: Group,
  targets: readonly Target[]
): Promise<boolean> {
  if (targets.length === 0) return false;
  const { RegisterTargetsCommand } = await import('@aws-sdk/client-vpc-lattice');
  debug(`Registering ${targets.length} target(s) of a target group AWS does not hold`);
  try {
    for (let from = 0; from < targets.length; from += REGISTER_BATCH) {
      throwIfDeadlineExpired();
      const answer: RegisterTargetsCommandOutput = await client.send(
        new RegisterTargetsCommand({
          targetGroupIdentifier: physicalId,
          targets: targets.slice(from, from + REGISTER_BATCH),
        })
      );
      const [refused] = answer.unsuccessful ?? [];
      if (refused !== undefined) {
        warn?.(
          `VPC Lattice did not register a target again: ${refused.failureMessage ?? refused.failureCode ?? 'no reason given'}`
        );
        return true;
      }
    }
    return false;
  } catch (error) {
    warn?.(`Could not register the targets again: ${describeAwsFailure(error).detail}`);
    return true;
  }
}

function withoutTargets(
  model: Record<string, unknown>,
  keys: ReadonlySet<string>
): Record<string, unknown> {
  if (keys.size === 0) return model;
  const targets = (model[LATTICE_TARGETS_KEY] as unknown[] | undefined)?.filter(
    (entry) => !targetsOf({ ...model, Targets: [entry] }).some((target) => keys.has(keyOf(target)))
  );
  return targets === undefined ? model : { ...model, [LATTICE_TARGETS_KEY]: targets };
}

async function targetStates(
  client: VPCLatticeClient,
  targetGroupIdentifier: string
): Promise<{ draining: Set<string>; registered: Set<string> }> {
  const { ListTargetsCommand } = await import('@aws-sdk/client-vpc-lattice');
  const draining = new Set<string>();
  const registered = new Set<string>();
  let nextToken: string | undefined;
  do {
    const page: ListTargetsCommandOutput = await client.send(
      new ListTargetsCommand({ targetGroupIdentifier, ...(nextToken && { nextToken }) })
    );
    for (const target of page.items ?? []) {
      (target.status === 'DRAINING' ? draining : registered).add(keyOf(target));
    }
    nextToken = page.nextToken;
  } while (nextToken);
  return { draining, registered };
}

async function withClient<T>(
  { region }: Group,
  use: (client: VPCLatticeClient) => Promise<T>
): Promise<T> {
  const { VPCLatticeClient } = await import('@aws-sdk/client-vpc-lattice');
  const own = await region();
  const client = new VPCLatticeClient({
    ...ambientClientDefaults(),
    ...(own !== undefined && { region: own }),
  });
  try {
    return await use(client);
  } finally {
    client.destroy();
  }
}
