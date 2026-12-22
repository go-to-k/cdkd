import { CdkdError } from '../../utils/error-handler.js';
import { safeMsg } from '../../utils/display-safe.js';
import { deadlineRetrySleep } from '../../deployment/resource-deadline.js';
import { isThrottlingError } from '../../deployment/retryable-errors.js';
import { isAccessDeniedError } from '../name-lookup.js';
import { isTransientReadFailure } from '../status-read-again.js';
import {
  PRE_DELETE_SNAPSHOT_POLL_INTERVAL_MS,
  PRE_DELETE_SNAPSHOT_TIMEOUT_MS,
  errMsg,
  finalSnapshotDelays,
  finalSnapshotNamePrefix,
} from './shared.js';

/**
 * Never retry a refused delete without the snapshot: Aurora, Neptune and DocDB accept
 * SkipFinalSnapshot while a final-snapshot delete is running.
 */

export interface ListedSnapshot {
  readonly id: string | undefined;
  readonly status: string | undefined;
  readonly createdAt?: Date | string | undefined;
  readonly sourceCreatedAt?: Date | string | undefined;
  readonly sourceOk?: boolean;
}

export interface SnapshotPage {
  readonly snapshots: readonly ListedSnapshot[];
  readonly marker?: string | undefined;
}

export const IN_FLIGHT_SNAPSHOT_MAX_PAGES = 20;
export const DELETE_STATUS_LAG_REREADS = 4;
export const DELETE_STATUS_LAG_INTERVAL_MS = 5_000;

const IN_PROGRESS = ['creating'] as const;
export const PRE_DELETE_JOIN_WINDOW_MS = 3 * 60 * 60 * 1_000;
/** Narrows the window so local clock skew against AWS fails closed. */
export const PRE_DELETE_JOIN_CLOCK_SKEW_MS = 15 * 60 * 1_000;
const IN_PROGRESS_OR_DONE = ['creating', 'available'] as const;

/**
 * Match the exact generated shape, not a prefix, which would also match a user's
 * `mydb-final-backup`.
 */
export function generatedFinalSnapshotName(sourceId: string, resourceType: string): RegExp {
  const prefix = finalSnapshotNamePrefix(sourceId, resourceType);
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}\\d{8}-\\d{6}$`);
}

function lower(value: string | undefined): string | undefined {
  return value?.toLowerCase();
}

export async function findCdkdFinalSnapshot(opts: {
  readonly sourceId: string;
  readonly resourceType: string;
  readonly listPage: (marker: string | undefined) => Promise<SnapshotPage>;
  readonly ownId?: string | undefined;
  readonly ownStatuses?: readonly string[];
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

export function isAwsFault(error: unknown, faults: readonly string[]): boolean {
  const strip = (value: unknown): string | undefined =>
    typeof value === 'string' ? value.replace(/Fault$/, '') : undefined;
  const e = error as { name?: unknown; Code?: unknown; code?: unknown } | undefined;
  const seen = [strip(e?.name), strip(e?.Code), strip(e?.code)];
  return faults.some((fault) => seen.includes(strip(fault)));
}

export interface InFlightStatusSite {
  readonly faults: readonly string[] | 'any';
  /** Resolves `undefined` only for a resource the service itself says is gone. */
  readonly readStatus: () => Promise<string | undefined>;
  readonly deletingStatuses: readonly string[];
  readonly laggingStatuses?: readonly string[];
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface InFlightDeleteSite extends InFlightStatusSite {
  readonly sourceId: string;
  readonly resourceType: string;
  readonly listSnapshots: (marker: string | undefined) => Promise<SnapshotPage>;
  /**
   * A template-named snapshot may be from an earlier generation, so only a `creating` one is
   * proof.
   */
  readonly templateNamedSnapshot?: boolean;
  readonly readSourceCreatedAt?: () => Promise<Date | string | undefined>;
}

function sameInstant(a: Date | string | undefined, b: Date | string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  const x = new Date(a).getTime();
  return !Number.isNaN(x) && x === new Date(b).getTime();
}

export function rdsFamilyClusterInFlightSite(opts: {
  readonly physicalId: string;
  readonly resourceType: string;
  readonly describe: () => Promise<
    { Status?: string | undefined; ClusterCreateTime?: Date | undefined } | undefined
  >;
  readonly isNotFound: (error: unknown) => boolean;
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
  return statusShowsDelete(site);
}

async function statusShowsDelete(site: InFlightStatusSite): Promise<boolean> {
  const deleting = site.deletingStatuses.map((s) => s.toLowerCase());
  const lagging = (site.laggingStatuses ?? []).map((s) => s.toLowerCase());
  for (let read = 0; ; read++) {
    let readAgain: boolean;
    try {
      const status = await site.readStatus();
      if (status === undefined) return true;
      const now = status.toLowerCase();
      if (deleting.includes(now)) return true;
      readAgain = lagging.includes(now);
    } catch (error) {
      readAgain = isTransientReadFailure(error);
    }
    if (!readAgain || site.sleep === undefined || read >= DELETE_STATUS_LAG_REREADS) {
      return false;
    }
    await site.sleep(DELETE_STATUS_LAG_INTERVAL_MS);
  }
}

/** The status can still read `available` for 10-20 s after AWS takes the delete. */
export function rdsFamilyInstanceStatusSite(
  describe: () => Promise<{ DBInstanceStatus?: string | undefined } | undefined>
): Omit<InFlightStatusSite, 'sleep'> {
  return {
    faults: ['InvalidDBInstanceStateFault'],
    deletingStatuses: ['deleting'],
    laggingStatuses: ['available', 'backing-up'],
    readStatus: async () => (await describe())?.DBInstanceStatus ?? 'unknown',
  };
}

/** By class only: a "not found" in another error's text says nothing about the instance. */
export function isDbInstanceGone(error: unknown): boolean {
  return isAwsFault(error, ['DBInstanceNotFoundFault']);
}

export function isDbClusterGone(error: unknown): boolean {
  return isAwsFault(error, ['DBClusterNotFoundFault']);
}

export function isCacheClusterGone(error: unknown): boolean {
  return isAwsFault(error, ['CacheClusterNotFoundFault']);
}

/**
 * Sends the delete of a type that takes no final snapshot. A refusal joins the delete already
 * under way only when the resource's own status reads it; the caller's gone-wait follows either.
 */
export async function sendDeleteOrJoin(
  send: () => Promise<unknown>,
  site: InFlightStatusSite & {
    readonly isNotFound: (error: unknown) => boolean;
    readonly assertRegion: () => Promise<void>;
    readonly logger: { debug(message: string): void };
    readonly what: string;
  }
): Promise<'sent' | 'joined'> {
  try {
    await send();
    return 'sent';
  } catch (error) {
    if (site.isNotFound(error)) throw error;
    const mayMeanDeleting =
      site.faults === 'any'
        ? !isAccessDeniedError(error) && !isThrottlingError(error)
        : isAwsFault(error, site.faults);
    if (!mayMeanDeleting) throw error;
    const readStatus = async (): Promise<string | undefined> => {
      try {
        return await site.readStatus();
      } catch (readError) {
        if (site.isNotFound(readError)) return undefined;
        throw readError;
      }
    };
    const { sleep } = site;
    const backOff = sleep && ((ms: number) => deadlineRetrySleep(ms, error, sleep));
    if (!(await statusShowsDelete({ ...site, readStatus, ...(backOff && { sleep: backOff }) }))) {
      throw error;
    }
    await site.assertRegion();
    site.logger.debug(safeMsg`${site.what} is already deleting; waiting for it`);
    return 'joined';
  }
}

export interface PreDeleteSourceState {
  readonly status: string | undefined;
  readonly createdAt: Date | string | undefined;
}

/**
 * Redshift gives the same refusal for any running operation, so require a delete status plus a
 * cdkd snapshot of this generation.
 */
export async function joinInFlightPreDeleteDelete(opts: {
  readonly sourceId: string;
  readonly resourceType: string;
  readonly logicalId: string;
  readonly noun: string;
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
