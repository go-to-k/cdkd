import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getActiveWorkloadAwsWiring, removeKeptWorkloadTempDir } from 'cdk-local/internal';
import { displayIdent, displaySafe, safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getLogger } from '../../utils/logger.js';
import { recordTask, type TaskIdentity } from './detached-record.js';
import type { EcsRunState } from './types.js';

/** Must match the marker file cdk-local's `keepTempFiles` writes; removal requires it. */
const KEPT_MARKER = 'kept';

export function keepWiringTempDirs(): string[] {
  return getActiveWorkloadAwsWiring()?.keepTempFiles?.() ?? [];
}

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
