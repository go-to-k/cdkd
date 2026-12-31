import { type MaskerFn } from '../../provisioning/masked-retry-logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { updatePartialMessage } from '../update-outcome.js';
import { maskedRollbackEventError, safe } from './messages.js';
import { revertedHow } from './masked-values-left.js';
import { rollbackFailedLine } from './failed-line.js';
import { noteRevertError } from './invalid-refusals.js';
import { noteUnrestoredSecrets } from './regenerated-scope.js';
import { regeneratedSecretAddresses, regeneratesOnRevert } from './regenerated-secrets.js';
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
  if (regeneratesOnRevert(op)) noteUnrestoredSecrets(regeneratedSecretAddresses(op));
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

export function logAttemptReverted(
  op: FailedOperation,
  partial: string | undefined,
  logger: RollbackExecutorContext['logger'],
  mask: MaskerFn
): void {
  if (partial !== undefined) {
    logger.warn(
      mask(`  Rollback: ${safe(op.logicalId)} reverted, ${updatePartialMessage(partial)}`)
    );
  } else {
    logger.info(safeMsg`  Rollback: ${safe(op.logicalId)} reverted ${revertedHow(op)}`);
  }
}
