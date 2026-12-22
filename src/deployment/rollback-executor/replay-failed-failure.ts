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
