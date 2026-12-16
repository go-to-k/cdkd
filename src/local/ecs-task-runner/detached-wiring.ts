import { getActiveWorkloadAwsWiring, removeKeptWorkloadTempDir } from 'cdk-local/internal';
import { safeMsg } from '../../utils/display-safe.js';
import { getLogger } from '../../utils/logger.js';
import { recordTask, type TaskIdentity } from './detached-record.js';
import type { EcsRunState } from './types.js';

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
 * {@link recordTask} with the wiring's temp dirs taken over first. A record
 * that cannot be written leaves no owner, so the dirs go again before the
 * error does; the caller then removes the containers.
 */
export function recordTaskKeepingWiring(
  identity: TaskIdentity,
  state: EcsRunState,
  profilePath?: string
): void {
  const dirs = keepWiringTempDirs();
  try {
    recordTask(identity, state, profilePath, dirs);
  } catch (err) {
    for (const dir of dirs) {
      try {
        removeKeptWorkloadTempDir(dir);
      } catch (removeErr) {
        getLogger().debug(safeMsg`Failed to remove ${dir}: ${(removeErr as Error).message}`);
      }
    }
    throw err;
  }
}
