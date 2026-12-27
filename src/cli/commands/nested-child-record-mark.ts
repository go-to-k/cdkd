import type { S3StateBackend } from '../../state/s3-state-backend.js';
import type { LockManager } from '../../state/lock-manager.js';
import { stackInstanceIdCarriedFrom } from '../../types/state.js';
import { nestedRecordParts } from '../../state/nested-stack-name.js';
import { hasCommandMark, withChildRecordChanged } from '../../state/nested-child-record.js';
import { NESTED_STACK_TYPE } from '../../provisioning/providers/nested-stack/shared.js';
import { defineOwnKey, hasOwnKey } from '../../utils/own-keys.js';

export interface ParentRowMarkDeps {
  stateBackend: Pick<S3StateBackend, 'getState' | 'saveState'>;
  lockManager: Pick<LockManager, 'acquireLock' | 'releaseLock'>;
  owner: string;
  operation: string;
}

/**
 * Marks the row of nested stack `stackName` in its parent, and each ancestor's row above it, so the
 * next deploy runs it although nothing else in the row changed. Answers the ancestor whose lock
 * another run holds, having written nothing.
 */
export async function markNestedRowsForNextDeploy(
  stackName: string,
  region: string,
  deps: ParentRowMarkDeps
): Promise<{ lockedBy?: string }> {
  const rows: Array<{ parent: string; logicalId: string }> = [];
  for (
    let parts = nestedRecordParts(stackName);
    parts !== undefined;
    parts = nestedRecordParts(parts.parentRecordName)
  ) {
    rows.push({ parent: parts.parentRecordName, logicalId: parts.logicalId });
  }
  const held: string[] = [];
  try {
    for (const { parent } of rows) {
      if (!(await deps.lockManager.acquireLock(parent, region, deps.owner, deps.operation))) {
        return { lockedBy: parent };
      }
      held.push(parent);
    }
    for (const { parent, logicalId } of rows) {
      if (!(await markRow(parent, region, logicalId, deps.stateBackend))) break;
    }
  } finally {
    for (const parent of held) {
      await deps.lockManager.releaseLock(parent, region).catch(() => undefined);
    }
  }
  return {};
}

/** Whether the parent records this nested stack. */
async function markRow(
  parent: string,
  region: string,
  logicalId: string,
  stateBackend: ParentRowMarkDeps['stateBackend']
): Promise<boolean> {
  const loaded = await stateBackend.getState(parent, region);
  const resources = loaded?.state.resources;
  if (loaded === null || loaded === undefined || !resources) return false;
  if (!hasOwnKey(resources, logicalId)) return false;
  const row = resources[logicalId];
  if (row?.resourceType !== NESTED_STACK_TYPE || typeof row.properties !== 'object') return false;
  if (hasCommandMark(row)) return true;
  const { skippedOutputs: _dropped, ...carried } = loaded.state;
  const marked = { ...resources };
  defineOwnKey(marked, logicalId, withChildRecordChanged(row));
  await stateBackend.saveState(
    parent,
    region,
    {
      ...carried,
      ...stackInstanceIdCarriedFrom(carried),
      resources: marked,
      lastModified: Date.now(),
    },
    { expectedEtag: loaded.etag, ...(loaded.migrationPending && { migrateLegacy: true }) }
  );
  return true;
}
