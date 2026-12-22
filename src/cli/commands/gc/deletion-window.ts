import { randomUUID } from 'node:crypto';
import type { Logger } from '../../../types/config.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { proseQuoted } from '../../../utils/pasteable-command.js';
import {
  GC_HEARTBEAT_INTERVAL_MS,
  GC_MARKER_TTL_MS,
  gcMarkerKey,
  isFreshRunning,
  readGcMarker,
  writeGcMarker,
  type GcMarkerBackend,
} from '../../../state/gc-marker.js';
import {
  listKeysForRefusal,
  unsettledDuringScan,
  type ListedStateObject,
} from '../state-file-keys.js';

export interface DeletionWindow {
  /**
   * Renews the marker once the interval passed. Throws, so nothing more is deleted, when another
   * run took the marker over or this run's last beat is old enough to read as dead.
   */
  readonly heartbeat: () => Promise<void>;
}

export interface DeletionWindowInput {
  backend: GcMarkerBackend & Pick<S3StateBackend, 'listRawObjects' | 'purgeNoncurrentVersions'>;
  region: string;
  /** The scan's first listing; undefined only when no scan ran (`bootstrap --destroy --force`). */
  scanListing: ListedStateObject[] | undefined;
  /** The command to re-run, built with `cdkdRemedy`. */
  rerun: string;
  logger: Logger;
  now?: () => number;
}

function concurrentRunRefusal(rerun: string, key: string): CdkdError {
  return new CdkdError(
    `Another gc or asset storage teardown is deleting from this region's asset storage (the ` +
      `marker ${key} says so and it was renewed recently) — deleted nothing. Re-run ` +
      `${proseQuoted(rerun)} once that run finished; a marker left by a run that died stops ` +
      `blocking ${GC_MARKER_TTL_MS / 60000} minutes after its last renewal.`,
    'GC_CONCURRENT_RUN'
  );
}

function changedDuringPromptRefusal(rerun: string, changed: string[], locked: string[]): CdkdError {
  return new CdkdError(
    `A deploy or rollback ran after the state bucket was scanned (${locked.length} lock(s), ` +
      `${changed.length} state file(s) or rollback journal(s) changed) — deleted nothing: it ` +
      `can name an asset the scan saw as unreferenced. Re-run ${proseQuoted(rerun)} once it ` +
      `finished.\n${listKeysForRefusal([...changed, ...locked])}`,
    changed.length === 0 ? 'GC_LOCKED' : 'GC_STATE_CHANGED'
  );
}

function stoppedRefusal(rerun: string, key: string, why: string): CdkdError {
  return new CdkdError(
    `Stopped deleting: ${why}, so a deploy may already treat this run as ended (marker ${key}). ` +
      `What was deleted stays deleted; re-run ${proseQuoted(rerun)} to finish.`,
    'GC_CONCURRENT_RUN'
  );
}

/**
 * Brackets the deletion: `running` written conditionally (a second live run is refused), the
 * bucket re-listed against the scan's listing, then `fn`, then `done`, IfMatch on our own write,
 * on every path. The order is load-bearing: `running` lands before the re-list, so a deploy whose
 * lock the re-list does not see reads `running` after taking it.
 */
export async function withDeletionWindow<T>(
  input: DeletionWindowInput,
  fn: (window: DeletionWindow) => Promise<T>
): Promise<T> {
  const now = input.now ?? Date.now;
  const key = gcMarkerKey(input.region);
  const runId = randomUUID();
  const current = await readGcMarker(input.backend, input.region);
  if (isFreshRunning(current)) throw concurrentRunRefusal(input.rerun, key);
  // Taken before the write: the marker's renewal time can only be later than this.
  let lastBeat = now();
  const first = await writeGcMarker(
    input.backend,
    input.region,
    { state: 'running', runId, heartbeatMs: lastBeat },
    current?.etag ?? null
  );
  if (first === 'conflict') throw concurrentRunRefusal(input.rerun, key);
  let etag = first.etag;

  const window: DeletionWindow = {
    heartbeat: async () => {
      const elapsed = now() - lastBeat;
      // Elapsed on this host's clock: past this bound a reader could already see the marker dead.
      if (elapsed >= GC_MARKER_TTL_MS - GC_HEARTBEAT_INTERVAL_MS) {
        throw stoppedRefusal(input.rerun, key, 'the marker was not renewed in time');
      }
      if (elapsed < GC_HEARTBEAT_INTERVAL_MS) return;
      const beat = now();
      const written = await writeGcMarker(
        input.backend,
        input.region,
        { state: 'running', runId, heartbeatMs: beat },
        etag
      );
      if (written === 'conflict') {
        throw stoppedRefusal(input.rerun, key, 'another run took the marker over');
      }
      etag = written.etag;
      lastBeat = beat;
    },
  };

  try {
    if (input.scanListing !== undefined) {
      const { changed, locked } = unsettledDuringScan(
        input.scanListing,
        await input.backend.listRawObjects('')
      );
      if (changed.length > 0 || locked.length > 0) {
        throw changedDuringPromptRefusal(input.rerun, changed, locked);
      }
    }
    await window.heartbeat();
    return await fn(window);
  } finally {
    await closeWindow(input, key, { runId, heartbeatMs: now() }, etag);
  }
}

async function closeWindow(
  input: DeletionWindowInput,
  key: string,
  fields: { runId: string; heartbeatMs: number },
  etag: string
): Promise<void> {
  const lost = `Could not record the end of this run in ${key}`;
  const consequence =
    `deploys treat the run as ended ${GC_MARKER_TTL_MS / 60000} minutes after its last ` +
    `renewal, and check their assets again then.`;
  try {
    const written = await writeGcMarker(
      input.backend,
      input.region,
      { state: 'done', ...fields },
      etag
    );
    if (written === 'conflict') {
      input.logger.warn(safeMsg`${lost}: another run rewrote it first. ${consequence}`);
      return;
    }
  } catch (error) {
    input.logger.warn(safeMsg`${lost} (${describeAwsFailure(error).summary}); ${consequence}`);
    return;
  }
  // The state bucket is versioned: every renewal leaves a noncurrent version behind.
  await input.backend
    .purgeNoncurrentVersions([key], {
      objectDescription: "the gc marker, which records a region's asset deletion window",
    })
    .catch((error: unknown) =>
      input.logger.warn(
        safeMsg`Could not purge the earlier versions of ${key}: ${describeAwsFailure(error).summary}`
      )
    );
}
