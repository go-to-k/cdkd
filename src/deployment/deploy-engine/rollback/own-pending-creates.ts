import type { DeployEngine } from '../../deploy-engine.js';
import type { FailedOperation } from '../../rollback-executor.js';
import type { ResourceState, StackState } from '../../../types/state.js';
import {
  hasPendingCloudControlRequest,
  resolvePendingCloudControlRequests,
} from '../../cc-pending-requests.js';
import { getCurrentStackInstanceId } from '../../../provisioning/resource-name.js';
import { isInterruptedWaitError } from '../../../provisioning/interrupt-watch.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { displaySafe, safeMsg } from '../../../utils/display-safe.js';

export async function settleOwnPendingCreates(
  engine: DeployEngine,
  stackName: string,
  currentState: StackState,
  stateResources: Record<string, ResourceState>,
  failedOperations: FailedOperation[]
): Promise<FailedOperation[]> {
  const ownTokens = new Set(
    failedOperations
      .filter(hasPendingCloudControlRequest)
      .map((op) => op.pendingCloudControlRequest.requestToken)
  );
  if (ownTokens.size === 0 || engine.userInterrupted) return failedOperations;
  const settled = new Map<string, (op: FailedOperation) => FailedOperation>();
  try {
    await resolvePendingCloudControlRequests({
      journal: engine.stateBackend,
      loaded: await engine.stateBackend.loadRollbackJournal(stackName, engine.stackRegion),
      reader: () => engine.providerRegistry.getCloudControlProvider(),
      stackName,
      region: engine.stackRegion,
      command: 'deploy',
      logger: engine.logger,
      stateResources,
      otherCopies: currentState,
      stackInstanceId: getCurrentStackInstanceId() ?? currentState.stackInstanceId,
      ownRun: true,
      onlyTokens: ownTokens,
      onRewritten: (segments) => {
        engine.replacementRun.ccCreateSegments = segments;
      },
      onSettled: (token, settle) => settled.set(token, settle),
    });
  } catch (error) {
    engine.logger.warn(
      (isInterruptedWaitError(error)
        ? 'Interrupted while checking how a Cloud Control CREATE this deploy stopped waiting for ended'
        : safeMsg`Could not check how a Cloud Control CREATE this deploy stopped waiting for ended ` +
          safeMsg`(${displaySafe(describeAwsFailure(error).summary)})`) +
        '. The rollback journal keeps the request, and the next cdkd deploy, destroy or rollback ' +
        'checks it again.'
    );
  }
  if (settled.size === 0) return failedOperations;
  return failedOperations.map((op) => {
    const token = op.pendingCloudControlRequest?.requestToken;
    const settle = token === undefined ? undefined : settled.get(token);
    return settle === undefined ? op : settle(op);
  });
}
