import { CdkdError } from '../../utils/error-handler.js';
import { displaySafe } from '../../utils/display-safe.js';
import { markNonRetryable } from '../retryable-errors.js';
import { noteAccessKeyLetGo } from '../stack-access-keys.js';
import { startedCredentialReaders } from './started-credential-readers.js';
import type { ResourceState } from '../../types/state.js';
import type { CompletedOperation, FailedOperation } from './types.js';

export const ORPHAN_HELD_ROTATION = 'ORPHAN_HELD_ROTATION';

interface Segment {
  operations?: readonly CompletedOperation[];
  failedOperations?: readonly FailedOperation[];
}

/**
 * Refuses `--orphan` of a rotation whose new key a reader may hold: leaving it current would keep
 * it outside every held-copy record, so a later deploy could delete it.
 */
export function refuseOrphanedHeldRotations(
  segments: readonly Segment[],
  orphanLogicalIds: ReadonlySet<string>
): void {
  const refused = new Set<string>();
  for (const segment of segments) {
    for (const op of segment.operations ?? []) {
      if (!orphanLogicalIds.has(op.logicalId)) continue;
      if (startedCredentialReaders(op, false).length > 0) refused.add(op.logicalId);
    }
  }
  if (refused.size === 0) return;
  const ids = [...refused].sort();
  throw markNonRetryable(
    new CdkdError(
      `cdkd will not orphan ${ids.map((id) => displaySafe(id)).join(', ')}: the failed deploy rotated ` +
        `${ids.length === 1 ? 'this access key' : 'these access keys'}, and a resource reading ` +
        `the new key's secret started an operation (or the journal cannot tell), so it may hold ` +
        `the new key. Nothing was changed. Run the rollback without --orphan for ` +
        `${ids.length === 1 ? 'it' : 'them'}: it restores the old key and keeps the new one as a ` +
        `held old copy, which no deploy deletes until IAM reports it gone.`,
      ORPHAN_HELD_ROTATION
    )
  );
}

/** Lets every `--orphan` target's key go before the first replay step can reach its user. */
export function letGoOrphanTargets(
  segments: readonly Segment[],
  orphanLogicalIds: ReadonlySet<string>,
  stateResources: Readonly<Record<string, ResourceState>>
): void {
  for (const logicalId of orphanLogicalIds) {
    const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
    noteAccessKeyLetGo(record?.resourceType, record?.physicalId);
  }
  for (const segment of segments) {
    for (const op of [...(segment.operations ?? []), ...(segment.failedOperations ?? [])]) {
      if (orphanLogicalIds.has(op.logicalId)) noteAccessKeyLetGo(op.resourceType, op.physicalId);
    }
  }
}
