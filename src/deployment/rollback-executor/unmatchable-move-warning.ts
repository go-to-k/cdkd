import type { Logger } from '../../types/config.js';
import type { ResourceState } from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { shownLogicalId } from './messages.js';
import { deepEqual } from './plan/classify.js';
import type { CompletedOperation } from './types.js';

/** Names the readers a reversal's moved id cannot be replaced in. */
export function warnOfUnmatchableMove(
  op: CompletedOperation,
  stateResources: Record<string, ResourceState>,
  /** Whether this rollback puts the reader back on its old record. */
  restored: (id: string) => boolean,
  stackName: string,
  logger: Pick<Logger, 'warn'>
): void {
  // The earlier copy itself, unchanged: a reader put back on its old record names it again.
  const now = stateResources[op.logicalId];
  const back =
    now !== undefined &&
    now.physicalId === op.previousState?.physicalId &&
    deepEqual(now.attributes, op.previousState.attributes);
  const readers = Object.entries(stateResources)
    .filter(
      ([id, record]) =>
        id !== op.logicalId &&
        Array.isArray(record?.dependencies) &&
        record.dependencies.includes(op.logicalId) &&
        !(back && restored(id))
    )
    .map(([id]) => id)
    .sort();
  if (readers.length === 0) return;
  const id = shownLogicalId(op.logicalId);
  const move = back
    ? safeMsg`went back to the earlier copy of ${id}, whose physical id`
    : safeMsg`re-created ${id} under a new physical id that`;
  logger.warn(
    safeMsg`Rollback ${move} cannot be matched safely in its readers' records, so ${readers.map(shownLogicalId).join(', ')} may still reference the copy it replaced. Run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName))} to move them to the current one.`
  );
}
