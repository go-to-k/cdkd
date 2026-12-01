import { waitForGoneAfterDelete } from '../../delete-gone-wait.js';
import type { DirectDeleteLogger } from '../write-only-delete-parameters.js';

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
 * Serverless refuses a final snapshot of a namespace with no workgroup as
 * `ResourceNotFoundException` while the namespace stays `AVAILABLE`
 * (measured), and reading that as gone drops the record of a live resource.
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
    throw error;
  }
  await waitForGoneAfterDelete({
    what: opts.what,
    resourceType: opts.resourceType,
    describe: opts.status,
    logger: opts.logger,
    pollIntervalMs: POLL_INTERVAL_MS,
    maxWaitMs: MAX_WAIT_MS,
    ...(opts.consequence !== undefined && { consequence: opts.consequence }),
  });
}
