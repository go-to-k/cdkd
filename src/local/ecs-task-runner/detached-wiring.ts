import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getActiveWorkloadAwsWiring, removeKeptWorkloadTempDir } from 'cdk-local/internal';
import { displayIdent, displaySafe, safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getLogger } from '../../utils/logger.js';
import { recordTask, type TaskIdentity } from './detached-record.js';
import type { EcsRunState } from './types.js';

/** What cdk-local's `keepTempFiles` writes into each dir it hands over; removal requires it. */
const KEPT_MARKER = 'kept';

/**
 * go-to-k/cdkd#8401: the containers of a task that outlives cdkd bind-mount the
 * AWS wiring's temp files (CA bundle, Java trust store, sidecar config), which
 * the wiring's exit hook removes. Take them over, so they live as long as the
 * containers: recorded with the task, removed by `local stop-task`.
 */
export function keepWiringTempDirs(): string[] {
  return getActiveWorkloadAwsWiring()?.keepTempFiles?.() ?? [];
}

/**
 * {@link recordTask} with the wiring's temp dirs taken over first. A dir whose
 * kept marker could not be written is handed over but cannot be removed by
 * `stop-task`, so it is named for manual removal instead of recorded. A record
 * that cannot be written leaves no owner, so the dirs go again before the error
 * does; the caller then removes the containers.
 */
export function recordTaskKeepingWiring(
  identity: TaskIdentity,
  state: EcsRunState,
  profilePath?: string
): void {
  const kept = keepWiringTempDirs();
  const dirs = kept.filter((dir) => existsSync(join(dir, KEPT_MARKER)));
  const unmarked = kept.filter((dir) => !dirs.includes(dir));
  if (unmarked.length > 0) {
    getLogger().warn(
      safeMsg`The task containers mount files from ${unmarked.map((d) => displayIdent(d)).join(', ')}, which stop-task cannot remove; remove them after removing the containers.`
    );
  }
  try {
    recordTask(identity, state, profilePath, dirs);
  } catch (err) {
    for (const dir of dirs) {
      try {
        removeKeptWorkloadTempDir(dir);
      } catch (removeErr) {
        getLogger().warn(
          safeMsg`Could not remove ${displayIdent(dir)}: ${displaySafe(describeAwsFailure(removeErr).detail)} Remove it after the task's containers are gone.`
        );
      }
    }
    throw err;
  }
}
