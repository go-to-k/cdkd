import { type MaskerFn } from '../../provisioning/masked-retry-logger.js';
import { maskedRollbackEventError } from './messages.js';
import { rollbackFailedLine } from './failed-line.js';
import { noteRevertError } from './invalid-refusals.js';
import type {
  FailedOperation,
  FailedOpActionKind,
  RollbackExecutorContext,
  RollbackReplayResult,
} from './types.js';

/**
 * `replayFailedOperations`' catch for a failed op its replay could not
 * revert: the `--revert-failed` twin of `replaySingle`'s catch (issue #2031:
 * same plaintext bag, same DEFAULT-verbosity exposure). No registered refusal
 * is thrown on this path, so `rollbackFailureText` always takes its flat arm
 * here; it is called for the one spelling, not for a line (go-to-k/cdkd#4214).
 */
export function recordFailedOpRevertFailure(
  s: {
    readonly ctx: RollbackExecutorContext;
    readonly stackName: string;
    readonly result: RollbackReplayResult;
    readonly mask: MaskerFn;
  },
  op: FailedOperation,
  action: FailedOpActionKind,
  revertError: unknown,
  createRollbackRoute: 'sdk' | 'cc-api' | undefined
): void {
  const { ctx, stackName, result, mask } = s;
  ctx.logger.warn(rollbackFailedLine('failed-op ', op, revertError, mask, ctx));
  result.failures++;
  // go-to-k/cdkd#8470: as `replaySingle`'s catch, for the final message.
  if (action === 'revert-failed-update')
    noteRevertError(stackName, ctx.region, op.logicalId, revertError);
  const failedRoute = createRollbackRoute ?? op.provisionedBy;
  ctx.recordEvent?.({
    eventType: 'ROLLBACK_RESOURCE_FAILED',
    stackName,
    operation: op.changeType,
    logicalId: op.logicalId,
    resourceType: op.resourceType,
    ...(failedRoute && { provisionedBy: failedRoute }),
    error: maskedRollbackEventError(revertError, mask),
  });
}
