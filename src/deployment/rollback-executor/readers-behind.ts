import type { ResourceState } from '../../types/state.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { shownLogicalId } from './messages.js';
import { secretsRegeneratedSince } from './regenerated-scope.js';
import { recordReadsSecret } from './regenerated-secrets.js';
import type { FailedOperation, RollbackExecutorContext } from './types.js';

export function warnIfReaderBehind(
  logicalId: string,
  record: ResourceState | undefined,
  stackName: string,
  ctx: Pick<RollbackExecutorContext, 'logger' | 'region'>,
  restoredAt = 0
): void {
  const regenerated = secretsRegeneratedSince(restoredAt);
  if (record === undefined || !recordReadsSecret(record, regenerated, ctx.region)) return;
  ctx.logger.warn(
    safeMsg`Rollback: ${shownLogicalId(logicalId)} was not restored after a secret it reads, whose restore generated a new value, so it may keep the value from before that. Run ${proseQuoted(cdkdRemedy('cdkd drift', stackName, '--revert'))} after the rollback to restore it from the secret's current value.`
  );
}

/**
 * Failed updates revert before the completed ops, or from inside that replay, which warns itself. Waiting for a nested stack instead would delete
 * what it created while the failed update may still use it. `restoredAt` is the regenerated
 * revision after they were reverted.
 */
export function warnOfFailedReadersBehind(
  ops: readonly FailedOperation[],
  stateResources: Record<string, ResourceState>,
  stackName: string,
  ctx: Pick<RollbackExecutorContext, 'logger' | 'region'>,
  restoredAt: number
): void {
  for (const { logicalId } of ops.filter((op) => op.changeType === 'UPDATE')) {
    const record = Object.hasOwn(stateResources, logicalId) ? stateResources[logicalId] : undefined;
    warnIfReaderBehind(logicalId, record, stackName, ctx, restoredAt);
  }
}
