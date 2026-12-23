import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import type { RetainedResource, S3StateBackend } from '../state/s3-state-backend.js';
import { RetainedTimeUnconfirmedError } from '../state/retained-time.js';
import {
  displacedOrphanKeys,
  latestPerLogicalId,
  type ResourceState,
  type StackOrphanRecord,
  type StackState,
} from '../types/state.js';
import { replacementCreateAdoptsName } from './replacement-name-holder.js';
import {
  explicitNamePropertyFor,
  alternateNamePropertiesFor,
} from '../provisioning/resource-name.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { displayPhysicalId } from '../provisioning/secret-physical-id.js';
import { displayStackName, safeMsg } from '../utils/display-safe.js';
import { CdkdError } from '../utils/error-handler.js';
import { markNonRetryable } from './retryable-errors.js';
import type { KeptKeyWriter } from './stack-access-keys.js';

type RetainedBackend = Pick<
  S3StateBackend,
  'loadRetainedRecord' | 'saveRetainedResources' | 'ensureRetainedTombstone'
>;

const retainedQueues = new WeakMap<object, Map<string, { tail: Promise<unknown>; done: number }>>();

function retainedQueue(
  backend: object,
  stackName: string,
  region: string
): { tail: Promise<unknown>; done: number } {
  let queues = retainedQueues.get(backend);
  if (queues === undefined) retainedQueues.set(backend, (queues = new Map()));
  const key = JSON.stringify([stackName, region]);
  let queue = queues.get(key);
  if (queue === undefined) queues.set(key, (queue = { tail: Promise.resolve(), done: 0 }));
  return queue;
}

/** One read-modify-write of `retained.json` at a time per stack: overlapping ones lose entries. */
function serialRetained<T>(
  backend: object,
  stackName: string,
  region: string,
  fn: () => Promise<T>
): Promise<T> {
  const queue = retainedQueue(backend, stackName, region);
  const run = (): Promise<T> =>
    fn().finally(() => {
      queue.done++;
    });
  const next = queue.tail.then(run, run);
  queue.tail = next.catch(() => undefined);
  return next;
}

/** A `retained.json` read started early, and how many writes had finished when it started. */
export interface EarlierRead {
  read: Promise<readonly RetainedResource[] | null>;
  done: number;
}

export function startEarlierRetainedRead(
  backend: RetainedBackend,
  stackName: string,
  region: string
): EarlierRead {
  const done = retainedQueue(backend, stackName, region).done;
  const read = Promise.resolve().then(() => backend.loadRetainedRecord(stackName, region));
  read.catch(() => undefined);
  return { read, done };
}

/**
 * Records a Retain-kept access key in `retained.json` before its record is let go; a failed write
 * throws, so the caller keeps the record.
 */
export function keptAccessKeyWriter(
  backend: RetainedBackend,
  stackName: string,
  region: string
): KeptKeyWriter {
  return (entry) =>
    serialRetained(backend, stackName, region, async () => {
      try {
        const before = (await backend.loadRetainedRecord(stackName, region)) ?? [];
        await backend.saveRetainedResources(
          stackName,
          region,
          latestPerLogicalId([...before, entry], (e) => e)
        );
      } catch (error) {
        if (error instanceof RetainedTimeUnconfirmedError) return;
        throw markNonRetryable(
          new CdkdError(
            safeMsg`Could not record the kept access key ${String(displayPhysicalId(entry.resourceType, entry.physicalId))} ` +
              safeMsg`of ${displayStackName(stackName)} (${describeAwsFailure(error).summary}), so its ` +
              `record is not let go: a later delete of its IAM user would delete it. Re-run once the ` +
              `state bucket is writable.`,
            'KEPT_ACCESS_KEY_UNRECORDED'
          )
        );
      }
    });
}

/** Drops the entries a deploy re-adopted, by logical id AND type, in the stack's write queue. */
export function clearReadoptedRetained(
  backend: Pick<S3StateBackend, 'loadRetainedResources' | 'saveRetainedResources'>,
  stackName: string,
  region: string,
  readopted: ReadonlyArray<{ logicalId: string; resourceType: string }>
): Promise<void> {
  return serialRetained(backend, stackName, region, async () => {
    const kept = await backend.loadRetainedResources(stackName, region);
    await backend.saveRetainedResources(
      stackName,
      region,
      kept.filter(
        (entry) =>
          !readopted.some(
            (r) => r.logicalId === entry.logicalId && r.resourceType === entry.resourceType
          )
      )
    );
  });
}

function keptUnderGeneratedName(resource: ResourceState): resource is ResourceState & {
  physicalId: string;
} {
  if (typeof resource.physicalId !== 'string' || resource.physicalId === '') return false;
  const property = explicitNamePropertyFor(resource.resourceType);
  const properties = resource.properties as Record<string, unknown> | undefined;
  if (alternateNamePropertiesFor(resource.resourceType).some((p) => properties?.[p])) return false;
  return property === undefined || !properties?.[property];
}

/**
 * An entry licenses its holder by type and physical id alone, so record a name-adopting type only
 * if it can be re-adopted.
 */
export function keptForRetainedRecord(resource: ResourceState): resource is ResourceState & {
  physicalId: string;
} {
  const adoptableType = replacementCreateAdoptsName(resource.resourceType, 'sdk');
  return adoptableType ? keptForReadoption(resource) : keptUnderGeneratedName(resource);
}

export function keptForReadoption(resource: ResourceState): resource is ResourceState & {
  physicalId: string;
} {
  return (
    replacementCreateAdoptsName(resource.resourceType, resource.provisionedBy) &&
    keptUnderGeneratedName(resource)
  );
}

/**
 * An empty record is written on purpose: it is a tombstone that stops an older cdkd's history from
 * licensing adoption.
 */
export async function recordRetainedForReadoption(
  backend: Pick<
    S3StateBackend,
    'loadRetainedRecord' | 'saveRetainedResources' | 'ensureRetainedTombstone'
  >,
  stackName: string,
  region: string,
  kept: readonly RetainedResource[],
  logger: { warn(message: string): void },
  earlier?: EarlierRead
): Promise<void> {
  if (kept.length === 0) {
    try {
      await backend.ensureRetainedTombstone(stackName, region);
    } catch (error) {
      logger.warn(
        safeMsg`Could not write the empty kept-resource record of ${displayStackName(stackName)} ` +
          safeMsg`(${describeAwsFailure(error).summary}). Until one exists, a later deploy here may ` +
          `take back a resource an older cdkd kept; 'cdkd state orphan' writes it.`
      );
    }
    return;
  }
  try {
    const queue = retainedQueue(backend, stackName, region);
    await serialRetained(backend, stackName, region, async () => {
      // Never overwrite an unreadable record: its entries would be lost. A read taken before
      // another write finished is stale.
      const fresh = earlier === undefined || queue.done !== earlier.done;
      if (fresh) earlier?.read.catch(() => undefined);
      const before =
        (await (fresh ? backend.loadRetainedRecord(stackName, region) : earlier.read)) ?? [];
      await backend.saveRetainedResources(
        stackName,
        region,
        latestPerLogicalId([...before, ...kept], (e) => e)
      );
    });
  } catch (error) {
    if (error instanceof RetainedTimeUnconfirmedError) {
      logger.warn(
        safeMsg`Recorded the ${String(kept.length)} kept resource(s) of ${displayStackName(stackName)}, ` +
          safeMsg`but their time could not be confirmed from S3 ` +
          safeMsg`(${describeAwsFailure(error.cause).summary}); they carry this machine's clock instead.`
      );
      return;
    }
    logger.warn(
      safeMsg`Could not record the ${String(kept.length)} kept resource(s) of ${displayStackName(stackName)} ` +
        safeMsg`(${describeAwsFailure(error).summary}). A later deploy may refuse to create one over ` +
        safeMsg`its kept copy; adopt a kept one with ${proseQuoted(cdkdRemedy('cdkd import'))}.`
    );
  }
}

/**
 * Records in `retained.json`, before the save that drops them, the kept access keys a rollback's
 * later orphan of the same logical id displaces; each key is written once.
 */
export function displacedKeyRecorder(
  backend: Pick<
    S3StateBackend,
    'loadRetainedRecord' | 'saveRetainedResources' | 'ensureRetainedTombstone'
  >,
  stackName: string,
  region: string,
  logger: { warn(message: string): void }
): (
  previous: Pick<StackState, 'orphans'>,
  newly: readonly StackOrphanRecord[]
) => Promise<boolean> {
  const written = new Set<string>();
  return async (previous, newly) => {
    const displaced = displacedOrphanKeys(previous, newly).filter(
      (entry) => !written.has(entry.physicalId)
    );
    if (displaced.length === 0) return true;
    try {
      await serialRetained(backend, stackName, region, async () => {
        const before = (await backend.loadRetainedRecord(stackName, region)) ?? [];
        await backend.saveRetainedResources(
          stackName,
          region,
          latestPerLogicalId([...before, ...displaced], (e) => e)
        );
      });
    } catch (error) {
      if (!(error instanceof RetainedTimeUnconfirmedError)) {
        logger.warn(
          safeMsg`Could not record the kept access key(s) ${displaced.map((e) => String(displayPhysicalId(e.resourceType, e.physicalId))).join(', ')} ` +
            safeMsg`of ${displayStackName(stackName)} (${describeAwsFailure(error).summary}), so the ` +
            `state is not saved over the record that still names them.`
        );
        return false;
      }
    }
    for (const entry of displaced) written.add(entry.physicalId);
    return true;
  };
}

export class KeptForReadoption {
  private entries: RetainedResource[] = [];
  private earlier: EarlierRead | undefined;
  private inFlight: Promise<void> | undefined;

  private readonly backend: Pick<
    S3StateBackend,
    'loadRetainedRecord' | 'saveRetainedResources' | 'ensureRetainedTombstone'
  >;
  private readonly stackName: string;
  private readonly region: string;
  private readonly logger: { warn(message: string): void };

  constructor(
    backend: Pick<
      S3StateBackend,
      'loadRetainedRecord' | 'saveRetainedResources' | 'ensureRetainedTombstone'
    >,
    stackName: string,
    region: string,
    logger: { warn(message: string): void }
  ) {
    this.backend = backend;
    this.stackName = stackName;
    this.region = region;
    this.logger = logger;
  }

  get size(): number {
    return this.entries.length;
  }

  add(entry: RetainedResource): void {
    this.entries.push(entry);
    if (this.earlier === undefined) {
      this.earlier = startEarlierRetainedRead(this.backend, this.stackName, this.region);
    }
  }

  async flush(): Promise<void> {
    if (this.inFlight !== undefined) await this.inFlight;
    if (this.entries.length === 0) return;
    const kept = this.entries;
    const earlier = this.earlier;
    this.entries = [];
    this.earlier = undefined;
    const write = recordRetainedForReadoption(
      this.backend,
      this.stackName,
      this.region,
      kept,
      this.logger,
      earlier
    );
    this.inFlight = write;
    try {
      await write;
    } finally {
      if (this.inFlight === write) this.inFlight = undefined;
    }
  }
}
