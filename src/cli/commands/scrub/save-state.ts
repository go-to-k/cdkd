import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { isAmbiguousOutcomeError } from '../../../deployment/retryable-errors.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { displayStackName, safeMsg } from '../../../utils/display-safe.js';
import type { StackState } from '../../../types/state.js';
import { ScrubRefusalError } from './errors.js';
import { exportIndexKey } from '../../../state/state-key-layout.js';

export const SCRUBBED_STATE_OBJECT_DESCRIPTION =
  "the stack's earlier state.json versions, which may hold a plaintext secret";

export const SCRUBBED_EXPORT_INDEX_OBJECT_DESCRIPTION =
  "the region's pre-scrub exports index, which may hold the plaintext secret scrub rewrote";

/** Must match the private `S3StateBackend.getStateKey`. */
export function scrubbedStateKey(backend: S3StateBackend, stackName: string, region: string) {
  return `${backend.prefix}/${stackName}/${region}/state.json`;
}

/** Must match the private `S3StateBackend.getLegacyStateKey`. */
export function scrubbedLegacyStateKey(backend: S3StateBackend, stackName: string) {
  return `${backend.prefix}/${stackName}/state.json`;
}

export function stateHistoryKeys(
  backend: S3StateBackend,
  stackName: string,
  region: string,
  migrationPending: boolean | undefined
): string[] {
  return [
    scrubbedStateKey(backend, stackName, region),
    ...(migrationPending ? [scrubbedLegacyStateKey(backend, stackName)] : []),
  ];
}

/** The key `ExportIndexStore` writes. */
export function scrubbedExportIndexKey(backend: S3StateBackend, region: string) {
  return exportIndexKey(backend.prefix, region);
}

/**
 * The SDK stamps `$metadata.attempts` on the thrown error; `saveState` wraps it, so walk the cause
 * chain.
 */
function wasRetriedBySdk(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 8 && typeof current === 'object' && current !== null; depth++) {
    const attempts = (current as { $metadata?: { attempts?: unknown } }).$metadata?.attempts;
    if (typeof attempts === 'number' && attempts > 1) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Purge noncurrent versions whenever the PUT may have landed: a retried commit can surface only as
 * a 412. Callers hold the lock.
 */
export async function saveScrubbedState(
  stateBackend: S3StateBackend,
  stackName: string,
  region: string,
  state: StackState,
  loaded: { etag: string; migrationPending?: boolean | undefined }
): Promise<void> {
  let mayHaveWritten = false;
  try {
    // A legacy record's etag belongs to the legacy key, so `IfMatch` on the new key would fail.
    try {
      await stateBackend.saveState(stackName, region, state, {
        expectedEtag: loaded.etag,
        ...(loaded.migrationPending && { migrateLegacy: true }),
      });
    } catch (err) {
      mayHaveWritten = isAmbiguousOutcomeError(err) || wasRetriedBySdk(err);
      throw err;
    }
    mayHaveWritten = true;
    // `saveState`'s legacy delete only warns; a surviving legacy key still holds plaintext, so
    // verify it.
    if (loaded.migrationPending) {
      const legacyKey = scrubbedLegacyStateKey(stateBackend, stackName);
      let survives: boolean;
      try {
        survives = (await stateBackend.getRawObject(legacyKey)) !== null;
      } catch (err) {
        throw new ScrubRefusalError(
          safeMsg`${displayStackName(stackName)} was rewritten to the region-scoped state key, ` +
            safeMsg`but whether its legacy key ${legacyKey} still holds the pre-scrub record ` +
            safeMsg`could not be verified (${describeAwsFailure(err).detail}). ` +
            `Check that key yourself and, if it exists, delete it (aws s3api delete-object ` +
            `--bucket <state-bucket> --key <that key>), then purge its earlier versions as ` +
            `https://cdkd.dev/cli-scrub/#what-a-real-run-removes-and-what-it-cannot describes. A re-run will not check it again.`,
          'SCRUB_LEGACY_STATE_KEY_UNVERIFIED'
        );
      }
      if (survives) {
        throw new ScrubRefusalError(
          safeMsg`${displayStackName(stackName)} was rewritten to the region-scoped state key, ` +
            safeMsg`but its legacy key ${legacyKey} could not be deleted and still holds the ` +
            `pre-scrub record as its CURRENT object. Delete it (aws s3api delete-object ` +
            `--bucket <state-bucket> --key <that key>), then purge its earlier versions as ` +
            `https://cdkd.dev/cli-scrub/#what-a-real-run-removes-and-what-it-cannot describes.`,
          'SCRUB_LEGACY_STATE_KEY_SURVIVES'
        );
      }
    }
  } finally {
    if (mayHaveWritten) {
      await stateBackend.purgeNoncurrentVersions(
        stateHistoryKeys(stateBackend, stackName, region, loaded.migrationPending),
        { objectDescription: SCRUBBED_STATE_OBJECT_DESCRIPTION }
      );
    }
  }
}

export const SCRUB_CLEAN_SCOPE_NOTE =
  ' (scrub checks only values the template names through a {{resolve:...}} reference)';
