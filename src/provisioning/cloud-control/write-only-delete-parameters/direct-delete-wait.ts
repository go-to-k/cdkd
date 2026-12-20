import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import { halfTimeoutWaitCapMs } from '../../resource-timeout-registry.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { DirectDeleteLogger } from '../write-only-delete-parameters.js';
import {
  joinsInFlightDelete,
  type InFlightDeleteSite,
} from '../../final-snapshot/in-flight-delete.js';

/**
 * go-to-k/cdkd#7515: the delete-then-wait every `DirectDelete` sends, so each
 * resolves only once its resource is gone and never reads a failure as gone
 * without a read confirming it.
 */

/** How long the gone-wait polls: the delete handlers' own pace. */
const POLL_INTERVAL_MS = 15_000;
/**
 * The gone-wait's cap, under the default 30-minute per-resource deadline
 * that wraps the whole delete (`waitForGoneAfterDelete` halves it under an
 * explicit `--resource-timeout`). An accepted delete finishes on AWS's side
 * whatever the wait does.
 */
const MAX_WAIT_MS = 25 * 60_000;

/** An AWS error by its typed `name` (the SDK's exception class name). */
export function isNamed(error: unknown, ...names: string[]): boolean {
  const name = (error as { name?: unknown } | undefined)?.name;
  return typeof name === 'string' && names.includes(name);
}

/**
 * A status read for {@link deleteThenWaitGone}: `undefined` once gone
 * (`read` answers `undefined` for an empty listing, or the service's typed
 * not-found), else the status, `unknown` when AWS reports none.
 */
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
 * Send the delete, then wait until `status` reads the resource gone.
 *
 * A delete that FAILS counts as already-gone only when `status` reads it
 * gone: a service's typed not-found can name something else. Redshift
 * Serverless refuses a final snapshot of a namespace that never had a
 * workgroup as `ResourceNotFoundException` while the namespace stays
 * `AVAILABLE` (measured; one whose workgroup was deleted first is
 * snapshotted), and reading that as gone drops the record of a live resource.
 * Any other failure, and a status read that fails, keeps the delete's error.
 *
 * CloudFormation gave way here on purpose: its handler reads that refusal as
 * gone and reports the stack deleted over the live namespace (measured, an
 * orphan nothing tracks). cdkd keeps the record and fails with AWS's reason,
 * which names the fix (a workgroup, or no `FinalSnapshotName`).
 */
export async function deleteThenWaitGone(opts: {
  what: string;
  resourceType: string;
  logger: DirectDeleteLogger;
  remove: () => Promise<unknown>;
  status: () => Promise<string | undefined>;
  /** What a wait that stops early leaves behind (`waitForGoneAfterDelete`). */
  consequence?: string;
  /**
   * go-to-k/cdkd#7933: the template's final snapshot this delete sends, and
   * the site's reads. A refused delete then waits for one already under way
   * when that delete is taking this snapshot (`joinsInFlightDelete`).
   */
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
      throw error;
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
 * A resource back in `available` after its delete was accepted: the service
 * gave the delete up (a final snapshot that failed, say), so it will not
 * complete on its own and the record must stay. `waitForGoneAfterDelete`
 * trusts this only after a non-failed status or one poll interval, so a read
 * that still shows the pre-delete status does not trip it.
 */
function returnedAvailable(what: string, status: string): Error | undefined {
  // `DELETE_FAILED` (EKS add-on), `FAILED` (Bedrock agent): the delete
  // failed on AWS's side (#7515).
  if (!['available', 'delete_failed', 'failed'].includes(status.toLowerCase())) return undefined;
  return new Error(
    `${what} reads '${status}' after AWS accepted its delete, so AWS did not delete it ` +
      `(the delete, or a final snapshot it takes, failed). It is left in place and its record kept; ` +
      `check its events, then re-run.`
  );
}
