import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import { halfTimeoutWaitCapMs } from '../../resource-timeout-registry.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { markIfMisreadAsGone } from '../../already-deleted-message.js';
import type { DirectDeleteLogger } from '../write-only-delete-parameters.js';
import {
  joinsInFlightDelete,
  type InFlightDeleteSite,
} from '../../final-snapshot/in-flight-delete.js';

const POLL_INTERVAL_MS = 15_000;
const MAX_WAIT_MS = 25 * 60_000;

export function isNamed(error: unknown, ...names: string[]): boolean {
  const name = (error as { name?: unknown } | undefined)?.name;
  return typeof name === 'string' && names.includes(name);
}

export async function statusOrGone(
  read: () => Promise<{ status: string | undefined } | undefined>,
  notFound: readonly string[]
): Promise<string | undefined> {
  try {
    const found = await read();
    return found === undefined ? undefined : (found.status ?? 'unknown');
  } catch (error) {
    if (isNamed(error, ...notFound)) return undefined;
    throw error;
  }
}

/**
 * Typed not-found can name another resource (Redshift Serverless without workgroup): trust only
 * the status read.
 */
export async function deleteThenWaitGone(opts: {
  what: string;
  resourceType: string;
  logger: DirectDeleteLogger;
  remove: () => Promise<unknown>;
  status: () => Promise<string | undefined>;
  consequence?: string;
  inFlight?: {
    finalSnapshotName: string;
    site: Omit<InFlightDeleteSite, 'readStatus' | 'templateNamedSnapshot'>;
  };
}): Promise<void> {
  try {
    await opts.remove();
  } catch (error) {
    let gone = false;
    try {
      gone = (await opts.status()) === undefined;
    } catch {
      gone = false;
    }
    if (gone) return;
    if (
      opts.inFlight === undefined ||
      !(await joinsInFlightDelete(error, opts.inFlight.finalSnapshotName, {
        ...opts.inFlight.site,
        readStatus: opts.status,
        templateNamedSnapshot: true,
      }))
    ) {
      throw error instanceof Error ? markIfMisreadAsGone(error, error) : error;
    }
    opts.logger.debug(
      safeMsg`${opts.what} is already deleting with its final snapshot; waiting for it`
    );
  }
  await waitForGoneAfterDelete({
    what: opts.what,
    resourceType: opts.resourceType,
    describe: opts.status,
    logger: opts.logger,
    pollIntervalMs: POLL_INTERVAL_MS,
    maxWaitMs: halfTimeoutWaitCapMs(opts.resourceType, MAX_WAIT_MS),
    failedStatus: (status) => returnedAvailable(opts.what, status),
    ...(opts.consequence !== undefined && { consequence: opts.consequence }),
  });
}

/**
 * `available` after an accepted delete means AWS gave it up; trust it only after a non-failed
 * status or one poll interval: it may be the pre-delete one.
 */
function returnedAvailable(what: string, status: string): Error | undefined {
  if (!['available', 'delete_failed', 'failed'].includes(status.toLowerCase())) return undefined;
  return new Error(
    `${what} reads '${status}' after AWS accepted its delete, so AWS did not delete it ` +
      `(the delete, or a final snapshot it takes, failed). It is left in place and its record kept; ` +
      `check its events, then re-run.`
  );
}
