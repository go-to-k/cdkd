import { randomUUID } from 'node:crypto';
import type { Logger } from '../../../types/config.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { proseQuoted } from '../../../utils/pasteable-command.js';
import {
  GC_CALL_TIMEOUT_MS,
  GC_HEARTBEAT_INTERVAL_MS,
  GC_MARKER_TTL_MS,
  boundedCallSignal,
  noteCutShort,
  wasCutShort,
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
  /** Renews the marker once the interval passed, then `assertAlive`; call before every delete. */
  readonly heartbeat: () => Promise<void>;
  /**
   * Throws, so nothing more is deleted, once the last renewal may have aged past the lease by the
   * time a call started now ends. Call after every list page.
   */
  readonly assertAlive: () => void;
}

/** The longest a renewal may go unrenewed before this run stops deleting. */
export const GC_LEASE_MARGIN_MS = GC_MARKER_TTL_MS - GC_HEARTBEAT_INTERVAL_MS - GC_CALL_TIMEOUT_MS;

interface Sender {
  send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
}

/** Every send through it is aborted after `GC_CALL_TIMEOUT_MS`, retries included. */
export function boundedClient<T>(client: T): T {
  const inner = client as unknown as Sender;
  return {
    send: (command: unknown) => {
      const signal = boundedCallSignal();
      return inner.send(command, { abortSignal: signal }).catch((error: unknown) => {
        throw noteCutShort(error, signal);
      });
    },
  } as unknown as T;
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
 * on every path but a call cut short (that one leaves `running` to age out). The order is
 * load-bearing: `running` lands before the re-list, so a deploy whose lock the re-list does not
 * see reads `running` after taking it.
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

  // `lastBeat` is taken before each PUT is sent, so S3's LastModified is never older than it.
  const assertAlive = (): void => {
    if (now() - lastBeat >= GC_LEASE_MARGIN_MS) {
      throw stoppedRefusal(input.rerun, key, 'the marker was not renewed in time');
    }
  };
  const window: DeletionWindow = {
    assertAlive,
    heartbeat: async () => {
      assertAlive();
      if (now() - lastBeat < GC_HEARTBEAT_INTERVAL_MS) return;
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
      assertAlive();
    },
  };

  try {
    assertAlive();
    if (input.scanListing !== undefined) {
      let pageSignal: AbortSignal | undefined;
      const relisted = await input.backend
        .listRawObjects('', {
          pageSignal: () => (pageSignal = boundedCallSignal()),
          afterPage: assertAlive,
        })
        .catch((error: unknown) => {
          throw pageSignal === undefined ? error : noteCutShort(error, pageSignal);
        });
      const { changed, locked } = unsettledDuringScan(input.scanListing, relisted);
      if (changed.length > 0 || locked.length > 0) {
        throw changedDuringPromptRefusal(input.rerun, changed, locked);
      }
    }
    await window.heartbeat();
    const result = await fn(window);
    await closeWindow(input, key, { runId, heartbeatMs: now() }, etag);
    return result;
  } catch (error) {
    // A timed-out or aborted request may still complete at S3: `done` now would let a waiting
    // deploy check its assets before that delete lands, so `running` ages out instead.
    if (isCallCutShort(error)) {
      input.logger.warn(
        safeMsg`An S3 or ECR call in the deletion window timed out, and the request may still complete. ${key} stays running and ends ${GC_MARKER_TTL_MS / 60000} minutes after its last renewal: deploys using this region's asset storage wait up to that long.`
      );
      throw error;
    }
    await closeWindow(input, key, { runId, heartbeatMs: now() }, etag);
    throw error;
  }
}

/** A call this process gave up on, which the server may still be running. */
export function isCallCutShort(error: unknown): boolean {
  if (wasCutShort(error)) return true;
  const e = error as { name?: string } | null;
  return e?.name === 'TimeoutError' || e?.name === 'AbortError';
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
