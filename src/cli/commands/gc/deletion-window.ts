import { randomUUID } from 'node:crypto';
import type { Logger } from '../../../types/config.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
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
  /** Renews the marker once the interval passed; throws when another run took it over. */
  readonly heartbeat: () => Promise<void>;
}

export interface DeletionWindowInput {
  backend: GcMarkerBackend & Pick<S3StateBackend, 'listRawObjects'>;
  region: string;
  /** The scan's first listing; undefined only when no scan ran (`bootstrap --destroy --force`). */
  scanListing: ListedStateObject[] | undefined;
  command: 'cdkd gc' | 'cdkd bootstrap --destroy';
  logger: Logger;
  now?: () => number;
}

function concurrentRunRefusal(command: string, key: string): CdkdError {
  return new CdkdError(
    `Another 'cdkd gc' or 'cdkd bootstrap --destroy' is deleting from this region's asset ` +
      `storage (the marker ${key} says so and its heartbeat is fresh) — ${command} deleted ` +
      `nothing. Re-run it once that run finished; a marker left by a run that died stops ` +
      `blocking after ${GC_MARKER_TTL_MS / 60000} minutes.`,
    'GC_CONCURRENT_RUN'
  );
}

function changedDuringPromptRefusal(
  command: string,
  changed: string[],
  locked: string[]
): CdkdError {
  return new CdkdError(
    `A deploy or rollback ran after ${command} scanned the state bucket (${locked.length} ` +
      `lock(s), ${changed.length} state file(s) or rollback journal(s) changed) — deleted ` +
      `nothing: it can name an asset the scan saw as unreferenced. Re-run once it finished.\n` +
      listKeysForRefusal([...changed, ...locked]),
    changed.length === 0 ? 'GC_LOCKED' : 'GC_STATE_CHANGED'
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
  if (isFreshRunning(current, now())) throw concurrentRunRefusal(input.command, key);
  let lastBeat = now();
  const first = await writeGcMarker(
    input.backend,
    input.region,
    { state: 'running', runId, heartbeatMs: lastBeat },
    current?.etag ?? null
  );
  if (first === 'conflict') throw concurrentRunRefusal(input.command, key);
  let etag = first.etag;

  const window: DeletionWindow = {
    heartbeat: async () => {
      if (now() - lastBeat < GC_HEARTBEAT_INTERVAL_MS) return;
      const beat = now();
      const written = await writeGcMarker(
        input.backend,
        input.region,
        { state: 'running', runId, heartbeatMs: beat },
        etag
      );
      if (written === 'conflict') {
        throw new CdkdError(
          `${input.command} stopped deleting: another run took over the marker ${key}, so ` +
            `this run's heartbeat was too old to hold it. Re-run once that run finished.`,
          'GC_CONCURRENT_RUN'
        );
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
        throw changedDuringPromptRefusal(input.command, changed, locked);
      }
    }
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
    `deploys that reused an asset treat the run as ended once its heartbeat is ` +
    `${GC_MARKER_TTL_MS / 60000} minutes old, and re-check their assets then.`;
  try {
    const written = await writeGcMarker(
      input.backend,
      input.region,
      { state: 'done', ...fields },
      etag
    );
    if (written === 'conflict') {
      input.logger.warn(safeMsg`${lost}: another run rewrote it first. ${consequence}`);
    }
  } catch (error) {
    input.logger.warn(safeMsg`${lost} (${describeAwsFailure(error).summary}); ${consequence}`);
  }
}
