import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import {
  PRE_DELETE_SNAPSHOT_POLL_INTERVAL_MS,
  PRE_DELETE_SNAPSHOT_TIMEOUT_MS,
  errMsg,
  finalSnapshotDelays,
  finalSnapshotNamePrefix,
} from './shared.js';

/**
 * go-to-k/cdkd#7915, go-to-k/cdkd#7933: whether a delete that AWS refuses is
 * refused because an earlier delete of the same resource is still under way,
 * and whether that delete is taking a final snapshot cdkd can stand behind.
 *
 * A delete whose post-delete wait fails is retried whole (a throttled wait
 * poll in this run, or a re-run after the wait ran out), so the service's
 * `Delete*` is sent again while AWS is still deleting. Every site that sends
 * a final-snapshot delete (the `ATOMIC_FINAL_SNAPSHOT_TYPES` providers, the
 * Cloud Control direct deletes that forward a `FinalSnapshotName`, and the
 * Redshift / replication-group pre-delete snapshot) decides here, so a
 * snapshot request is never reported done on a delete that took none:
 *
 * - **No snapshot asked**: the resource's own status must read a delete
 *   (or the resource gone). An RDS-family describe can still read
 *   `available` / `backing-up` for 10-20 s after AWS took the delete
 *   (measured on #7933), so a site that lists those statuses re-reads a few
 *   times before giving up.
 * - **A snapshot asked**: the status alone proves nothing (that lag, and a
 *   delete in flight may have taken no snapshot, or someone else's). The
 *   proof is the snapshot itself, listed by its SOURCE: this delete's own
 *   identifier `creating` or `available` (this run's earlier attempt; on the
 *   RDS family the same identifier is refused as already existing, even after
 *   the resource is gone), or one of cdkd's generated `<id>-final-<timestamp>`
 *   names still `creating` (an earlier run's delete whose wait ran out). A
 *   `failed` or `deleting` snapshot, a user's snapshot, and a listing that
 *   cannot be read are no proof: the caller fails as before.
 *
 * Never a second delete with the snapshot dropped: Aurora, Neptune and DocDB
 * ACCEPT `SkipFinalSnapshot` while a final-snapshot delete runs (measured),
 * which would turn a refusal into a delete nobody asked for.
 */

/** One snapshot as a listing reports it. */
export interface ListedSnapshot {
  readonly id: string | undefined;
  readonly status: string | undefined;
  readonly createdAt?: Date | string | undefined;
  /**
   * When AWS created the SOURCE resource this snapshot was taken of (RDS
   * `InstanceCreateTime` / `ClusterCreateTime`, ElastiCache
   * `CacheClusterCreateTime`): equal to the live resource's, the snapshot is
   * of this generation.
   */
  readonly sourceCreatedAt?: Date | string | undefined;
  /**
   * `false` when the listing could not be narrowed to the source and this
   * snapshot names another one (an unfiltered listing, where cdkd's name
   * prefix is cut and two sources may share it).
   */
  readonly sourceOk?: boolean;
}

/** One page of a source's snapshot listing. */
export interface SnapshotPage {
  readonly snapshots: readonly ListedSnapshot[];
  readonly marker?: string | undefined;
}

/** Pages walked before a listing is given up as no proof (fail closed). */
export const IN_FLIGHT_SNAPSHOT_MAX_PAGES = 20;
/** Re-reads of a status that may still lag a delete AWS took. */
export const DELETE_STATUS_LAG_REREADS = 4;
export const DELETE_STATUS_LAG_INTERVAL_MS = 5_000;

const IN_PROGRESS = ['creating'] as const;
/**
 * How old a finished pre-delete snapshot may be and still prove the delete in
 * flight followed it: the snapshot wait's cap, the Redshift settle wait and
 * the delete itself, rounded up.
 */
export const PRE_DELETE_JOIN_WINDOW_MS = 3 * 60 * 60 * 1_000;
/**
 * The window is measured on this machine's clock against AWS's snapshot
 * start time (no AWS-side "now" is in these responses). It is narrowed by this
 * margin, so a local clock up to this far behind AWS still never widens it,
 * and a clock ahead of AWS only narrows it: skew fails closed.
 */
export const PRE_DELETE_JOIN_CLOCK_SKEW_MS = 15 * 60 * 1_000;
const IN_PROGRESS_OR_DONE = ['creating', 'available'] as const;

/**
 * cdkd's own generated final-snapshot name for `sourceId`: the exact
 * `<sanitized-id>-final-<yyyymmdd>-<hhmmss>` shape, never a bare prefix, which
 * would also match a user's `mydb-final-backup`.
 */
export function generatedFinalSnapshotName(sourceId: string, resourceType: string): RegExp {
  const prefix = finalSnapshotNamePrefix(sourceId, resourceType);
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}\\d{8}-\\d{6}$`);
}

function lower(value: string | undefined): string | undefined {
  return value?.toLowerCase();
}

/**
 * The first snapshot of the source that proves cdkd's final snapshot is being
 * (or was) taken, else `undefined`, also on any read failure:
 *
 * - `ownId` in one of `ownStatuses` (default `creating` / `available`);
 * - a generated name ({@link generatedFinalSnapshotName}) still `creating`
 *   (it cannot span two generations of the resource), or `available` when
 *   `finishedIsThisGeneration` says it is of the live resource (unset: never).
 *
 * A snapshot whose `sourceOk` is `false` is never proof.
 *
 * Status compares case-insensitively (Redshift Serverless answers upper case).
 */
export async function findCdkdFinalSnapshot(opts: {
  readonly sourceId: string;
  readonly resourceType: string;
  readonly listPage: (marker: string | undefined) => Promise<SnapshotPage>;
  readonly ownId?: string | undefined;
  readonly ownStatuses?: readonly string[];
  /** `false` when the name is the template's, not cdkd's (a direct delete). */
  readonly matchGenerated?: boolean;
  readonly finishedIsThisGeneration?: ((snapshot: ListedSnapshot) => boolean) | undefined;
}): Promise<string | undefined> {
  const ownStatuses = opts.ownStatuses ?? IN_PROGRESS_OR_DONE;
  const generated =
    opts.matchGenerated === false
      ? undefined
      : generatedFinalSnapshotName(opts.sourceId, opts.resourceType);
  const proves = (snapshot: ListedSnapshot): boolean => {
    const status = lower(snapshot.status);
    if (snapshot.id === undefined || status === undefined) return false;
    if (snapshot.sourceOk === false) return false;
    if (opts.ownId !== undefined && snapshot.id === opts.ownId && ownStatuses.includes(status)) {
      return true;
    }
    if (generated === undefined || !generated.test(snapshot.id)) return false;
    if (status === 'creating') return true;
    return status === 'available' && opts.finishedIsThisGeneration?.(snapshot) === true;
  };
  try {
    let marker: string | undefined;
    for (let page = 0; page < IN_FLIGHT_SNAPSHOT_MAX_PAGES; page++) {
      const listed = await opts.listPage(marker);
      const found = listed.snapshots.find(proves);
      if (found !== undefined) return found.id;
      marker = listed.marker;
      if (marker === undefined || marker === '') return undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Whether `error` is one of `faults`, by SDK `name` or wire `Code`, `Fault` suffix optional. */
export function isAwsFault(error: unknown, faults: readonly string[]): boolean {
  const strip = (value: unknown): string | undefined =>
    typeof value === 'string' ? value.replace(/Fault$/, '') : undefined;
  const e = error as { name?: unknown; Code?: unknown; code?: unknown } | undefined;
  const seen = [strip(e?.name), strip(e?.Code), strip(e?.code)];
  return faults.some((fault) => seen.includes(strip(fault)));
}

/** One site's reads for {@link joinsInFlightDelete}. */
export interface InFlightDeleteSite {
  readonly sourceId: string;
  readonly resourceType: string;
  /**
   * The refusals that may mean a delete is under way: the service's state
   * fault, and on the RDS family the duplicate-snapshot fault. `'any'` for a
   * service whose refusal was not measured: the decision is then the
   * provenance below alone.
   */
  readonly faults: readonly string[] | 'any';
  /** The resource's status, `undefined` once gone; throws when unreadable. */
  readonly readStatus: () => Promise<string | undefined>;
  /** Statuses that read the resource's own delete under way. */
  readonly deletingStatuses: readonly string[];
  /** Statuses a describe may still show right after AWS took a delete. */
  readonly laggingStatuses?: readonly string[];
  readonly sleep?: (ms: number) => Promise<void>;
  /** The source's snapshots, one page per call. */
  readonly listSnapshots: (marker: string | undefined) => Promise<SnapshotPage>;
  /**
   * The template names the snapshot, so it may outlive an earlier generation
   * of the resource under the same name: only one still `creating` proves the
   * delete in flight took it. Unset, the name is cdkd's timestamped one.
   */
  readonly templateNamedSnapshot?: boolean;
  /**
   * When AWS created the live resource (`undefined` when unknown or gone;
   * throws when unreadable). Given, a cdkd final snapshot already `available`
   * whose `sourceCreatedAt` equals it proves a delete of THIS generation took
   * it: the atomic types snapshot only inside their own delete. That is a
   * re-run after the wait ran out, when the snapshot is usually done.
   */
  readonly readSourceCreatedAt?: () => Promise<Date | string | undefined>;
}

/** Same instant, both known. */
function sameInstant(a: Date | string | undefined, b: Date | string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  const x = new Date(a).getTime();
  return !Number.isNaN(x) && x === new Date(b).getTime();
}

/**
 * The shared site of an RDS, Neptune or DocDB DB cluster (one API shape
 * across the three clients). Measured on #7933: a second delete is refused
 * with `InvalidDBClusterStateFault`, or `DBClusterSnapshotAlreadyExistsFault`
 * when it names the same final snapshot (also once the cluster is gone); the
 * cluster reads `backing-up` or `available` for a while before `deleting`.
 */
export function rdsFamilyClusterInFlightSite(opts: {
  readonly physicalId: string;
  readonly resourceType: string;
  /** The cluster as `DescribeDBClusters` answers it; throws when unreadable. */
  readonly describe: () => Promise<
    { Status?: string | undefined; ClusterCreateTime?: Date | undefined } | undefined
  >;
  readonly isNotFound: (error: unknown) => boolean;
  /** `DescribeDBClusterSnapshots` for this cluster at `marker`. */
  readonly describeSnapshots: (marker: string | undefined) => Promise<{
    DBClusterSnapshots?:
      | Array<{
          DBClusterSnapshotIdentifier?: string | undefined;
          Status?: string | undefined;
          ClusterCreateTime?: Date | undefined;
        }>
      | undefined;
    Marker?: string | undefined;
  }>;
  readonly sleep: (ms: number) => Promise<void>;
}): InFlightDeleteSite {
  return {
    sourceId: opts.physicalId,
    resourceType: opts.resourceType,
    faults: ['InvalidDBClusterStateFault', 'DBClusterSnapshotAlreadyExistsFault'],
    deletingStatuses: ['deleting'],
    laggingStatuses: ['available', 'backing-up'],
    sleep: opts.sleep,
    readStatus: async () => {
      try {
        const cluster = await opts.describe();
        return cluster === undefined ? 'unknown' : (cluster.Status ?? 'unknown');
      } catch (error) {
        if (opts.isNotFound(error)) return undefined;
        throw error;
      }
    },
    readSourceCreatedAt: async () => {
      try {
        return (await opts.describe())?.ClusterCreateTime;
      } catch (error) {
        if (opts.isNotFound(error)) return undefined;
        throw error;
      }
    },
    listSnapshots: async (marker) => {
      const response = await opts.describeSnapshots(marker);
      return {
        snapshots: (response.DBClusterSnapshots ?? []).map((s) => ({
          id: s.DBClusterSnapshotIdentifier,
          status: s.Status,
          sourceCreatedAt: s.ClusterCreateTime,
        })),
        marker: response.Marker,
      };
    },
  };
}

/**
 * Whether the caller may treat its refused delete as the one already under
 * way and go on to its gone-wait, instead of failing. See the module comment
 * for the rule; `finalSnapshotId` is what this delete asked for.
 */
export async function joinsInFlightDelete(
  error: unknown,
  finalSnapshotId: string | undefined,
  site: InFlightDeleteSite
): Promise<boolean> {
  if (site.faults !== 'any' && !isAwsFault(error, site.faults)) return false;
  if (finalSnapshotId !== undefined) {
    const templateNamed = site.templateNamedSnapshot === true;
    let liveCreatedAt: Date | string | undefined;
    if (!templateNamed && site.readSourceCreatedAt !== undefined) {
      try {
        liveCreatedAt = await site.readSourceCreatedAt();
      } catch {
        liveCreatedAt = undefined;
      }
    }
    return (
      (await findCdkdFinalSnapshot({
        sourceId: site.sourceId,
        resourceType: site.resourceType,
        listPage: site.listSnapshots,
        ownId: finalSnapshotId,
        ownStatuses: templateNamed ? IN_PROGRESS : IN_PROGRESS_OR_DONE,
        matchGenerated: !templateNamed,
        finishedIsThisGeneration: (snapshot) =>
          sameInstant(snapshot.sourceCreatedAt, liveCreatedAt),
      })) !== undefined
    );
  }
  const deleting = site.deletingStatuses.map((s) => s.toLowerCase());
  const lagging = (site.laggingStatuses ?? []).map((s) => s.toLowerCase());
  for (let read = 0; ; read++) {
    let status: string | undefined;
    try {
      status = await site.readStatus();
    } catch {
      return false;
    }
    if (status === undefined) return true;
    const now = status.toLowerCase();
    if (deleting.includes(now)) return true;
    if (!lagging.includes(now) || site.sleep === undefined || read >= DELETE_STATUS_LAG_REREADS) {
      return false;
    }
    await site.sleep(DELETE_STATUS_LAG_INTERVAL_MS);
  }
}

/** A pre-delete snapshot source as its describe reads it, `undefined` once gone. */
export interface PreDeleteSourceState {
  readonly status: string | undefined;
  /** When AWS created this generation of the resource. */
  readonly createdAt: Date | string | undefined;
}

/**
 * go-to-k/cdkd#7933: the pre-delete snapshot (Redshift cluster, replication
 * group) was refused because the source is not snapshottable. That is joined
 * as a delete already under way only when the source's OWN status reads a
 * delete (Redshift answers the same refusal for any running operation,
 * measured) AND one of cdkd's generated final snapshots of THIS generation of
 * the source exists, in progress or done: the pre-delete flow finishes the
 * snapshot before it sends the delete, so an earlier run's delete leaves an
 * `available` one. A finished one counts only when it started after the
 * source's creation (an earlier generation under the same name is no proof)
 * and within {@link PRE_DELETE_JOIN_WINDOW_MS} (a cdkd delete follows its
 * snapshot at once, so an older one came from a delete that did not happen);
 * with no creation time, only an in-progress one.
 *
 * Joined, it waits until the source is gone, then until that snapshot reads
 * `available`, and returns its id; `null` when the source is already gone
 * (nothing left to snapshot, as the caller's own not-found arm answers);
 * `undefined` when not joinable, so the caller refuses: a delete taking no
 * cdkd snapshot is never reported as one that did.
 */
export async function joinInFlightPreDeleteDelete(opts: {
  readonly sourceId: string;
  readonly resourceType: string;
  readonly logicalId: string;
  readonly noun: string;
  /** Throws when unreadable (no join). */
  readonly readState: () => Promise<PreDeleteSourceState | undefined>;
  readonly deletingStatuses: readonly string[];
  readonly listSnapshots: (marker: string | undefined) => Promise<SnapshotPage>;
  readonly logger: { info(message: string): void; debug(message: string): void };
  readonly stop?: (() => boolean) | undefined;
}): Promise<string | null | undefined> {
  let state: PreDeleteSourceState | undefined;
  try {
    state = await opts.readState();
  } catch {
    return undefined;
  }
  if (state === undefined) return null;
  if (!opts.deletingStatuses.includes(lower(state.status) ?? '')) return undefined;
  const created = state.createdAt === undefined ? Number.NaN : new Date(state.createdAt).getTime();
  const freshFrom = Date.now() - PRE_DELETE_JOIN_WINDOW_MS + PRE_DELETE_JOIN_CLOCK_SKEW_MS;
  const snapshotId = await findCdkdFinalSnapshot({
    sourceId: opts.sourceId,
    resourceType: opts.resourceType,
    listPage: opts.listSnapshots,
    finishedIsThisGeneration: (snapshot) => {
      if (Number.isNaN(created) || snapshot.createdAt === undefined) return false;
      const started = new Date(snapshot.createdAt).getTime();
      return started >= created && started >= freshFrom;
    },
  });
  if (snapshotId === undefined) return undefined;
  opts.logger.info(
    safeMsg`${opts.logicalId} (${opts.sourceId}) is already being deleted after cdkd's final snapshot ` +
      safeMsg`${snapshotId}; waiting for that delete — DeletionPolicy: Snapshot`
  );
  const deadline = Date.now() + PRE_DELETE_SNAPSHOT_TIMEOUT_MS;
  for (;;) {
    if (opts.stop?.() === true) {
      throw new CdkdError(
        `Stopped waiting for the delete of ${opts.logicalId} (${opts.sourceId}) already under way: ` +
          `the run was interrupted. Its final snapshot ${snapshotId} is kept; re-run to confirm the delete.`,
        'FINAL_SNAPSHOT_FAILED'
      );
    }
    await finalSnapshotDelays.sleep(PRE_DELETE_SNAPSHOT_POLL_INTERVAL_MS);
    let now: PreDeleteSourceState | undefined;
    try {
      now = await opts.readState();
    } catch (error) {
      opts.logger.debug(
        safeMsg`Could not read ${opts.sourceId} while waiting for its delete: ${errMsg(error)}`
      );
      now = { status: 'unknown', createdAt: undefined };
    }
    if (now === undefined) {
      await confirmSnapshotAvailable(opts, snapshotId, deadline);
      return snapshotId;
    }
    if (lower(now.status) === 'available') {
      throw new CdkdError(
        `The delete of ${opts.logicalId} (${opts.sourceId}) already under way stopped: the ${opts.noun} ` +
          `is 'available' again. It was NOT deleted; its final snapshot ${snapshotId} is kept. Re-run the delete.`,
        'FINAL_SNAPSHOT_FAILED'
      );
    }
    if (Date.now() >= deadline) {
      throw new CdkdError(
        `Timed out waiting for the delete of ${opts.logicalId} (${opts.sourceId}) already under way ` +
          `(status '${now.status ?? 'unknown'}'). Its final snapshot ${snapshotId} is kept; re-run the delete.`,
        'FINAL_SNAPSHOT_TIMEOUT'
      );
    }
  }
}

/**
 * After a joined pre-delete delete, the snapshot it followed must read
 * `available` before the delete is reported done (a `creating` one may still
 * fail). Polled through the same source listing.
 */
async function confirmSnapshotAvailable(
  opts: {
    readonly sourceId: string;
    readonly logicalId: string;
    readonly listSnapshots: (marker: string | undefined) => Promise<SnapshotPage>;
    readonly stop?: (() => boolean) | undefined;
  },
  snapshotId: string,
  deadline: number
): Promise<void> {
  for (;;) {
    let status: string | undefined;
    let listingComplete = false;
    try {
      let marker: string | undefined;
      for (let page = 0; page < IN_FLIGHT_SNAPSHOT_MAX_PAGES && status === undefined; page++) {
        const listed = await opts.listSnapshots(marker);
        status = lower(listed.snapshots.find((s) => s.id === snapshotId)?.status);
        marker = listed.marker;
        if (marker === undefined || marker === '') {
          listingComplete = true;
          break;
        }
      }
    } catch {
      status = 'unknown';
    }
    if (status === undefined && !listingComplete) {
      throw new CdkdError(
        `${opts.logicalId} (${opts.sourceId}) was deleted, but its final snapshot ${snapshotId} ` +
          `could not be read within ${String(IN_FLIGHT_SNAPSHOT_MAX_PAGES)} pages of the snapshot listing. ` +
          `Check the snapshot before relying on it.`,
        'FINAL_SNAPSHOT_FAILED'
      );
    }
    if (status === 'available') return;
    if (status === undefined || (status !== 'creating' && status !== 'unknown')) {
      throw new CdkdError(
        `${opts.logicalId} (${opts.sourceId}) was deleted, but its final snapshot ${snapshotId} ` +
          `reads '${status ?? 'absent'}', not 'available'. Check the snapshot before relying on it.`,
        'FINAL_SNAPSHOT_FAILED'
      );
    }
    if (Date.now() >= deadline || opts.stop?.() === true) {
      throw new CdkdError(
        `${opts.logicalId} (${opts.sourceId}) was deleted; its final snapshot ${snapshotId} did not ` +
          `read 'available' before cdkd stopped waiting. Check the snapshot, then re-run.`,
        'FINAL_SNAPSHOT_TIMEOUT'
      );
    }
    await finalSnapshotDelays.sleep(PRE_DELETE_SNAPSHOT_POLL_INTERVAL_MS);
  }
}
