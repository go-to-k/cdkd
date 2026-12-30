import { loadJournalRetryingThrottles } from '../../../deployment/journaled-baseline-scope.js';
import { buildReadCurrentStateContext } from '../../../deployment/read-current-state-context.js';
import { hasUnexplainedMember } from '../../../provisioning/sibling-owned-members/unexplained-members.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { ConsoleLogger } from '../../../utils/logger.js';
import {
  type CrossStackWriters,
  NO_CROSS_STACK_WRITERS,
  loadCrossStackWriters,
  unreadableStacksFor,
  unreadableStacksRemedy,
} from '../../../deployment/cross-stack-writers.js';
import type { StackState } from '../../../types/state.js';
import {
  captureObservedForImportedResources,
  type ObservedCaptureOptions,
} from './observed-capture.js';

type Capture = Parameters<typeof captureObservedForImportedResources>;
export type CaptureArgs = [
  Capture[0],
  Capture[1],
  Capture[2],
  Capture[3],
  Capture[4],
  Capture[5],
  Capture[6]?,
];

interface ImportedStack {
  stateBackend: S3StateBackend;
  logger: ConsoleLogger;
  stackName: string;
  region: string;
}

/**
 * How to capture with the region's other stacks known. A readback whose member no record explains
 * is refused while a stack is unreadable, or while the children of this import, with
 * `childrenFollow`, have no record yet.
 */
export async function captureOptionsFor(
  stack: ImportedStack,
  state: StackState,
  childrenFollow: boolean
): Promise<
  ObservedCaptureOptions &
    Required<Pick<ObservedCaptureOptions, 'loadJournal'>> & { refused: ReadonlySet<string> }
> {
  const { stateBackend, logger, stackName, region } = stack;
  let others: CrossStackWriters = NO_CROSS_STACK_WRITERS;
  let failure: string | undefined;
  try {
    others = await loadCrossStackWriters(stateBackend, stackName, region, state);
  } catch (err) {
    failure = describeAwsFailure(err).summary;
  }
  const refused = new Set<string>();
  return {
    siblings: others.siblings,
    loadJournal: () =>
      loadJournalRetryingThrottles(stateBackend, stackName, region).catch((err: unknown) => {
        logger.warn(
          safeMsg`The rollback journal of this stack could not be read (${describeAwsFailure(err).summary}), so no drift baseline is stored for a resource whose answer from AWS may be incomplete.`
        );
        throw err;
      }),
    refused,
    refuses: (logicalId, readback) => {
      const record = state.resources[logicalId]!;
      const unread = failure ?? unreadableStacksFor(others, record.resourceType).join(', ');
      if (!childrenFollow && unread === '') return false;
      const open = hasUnexplainedMember(
        record.resourceType,
        record.physicalId,
        readback,
        record.properties,
        buildReadCurrentStateContext(state, logicalId, others.siblings).siblings ?? {},
        { certain: true }
      );
      if (!open) return false;
      refused.add(logicalId);
      if (!childrenFollow) {
        logger.warn(
          safeMsg`${logicalId} (${record.resourceType}): AWS holds a member this stack does not record, and the state of the region's other stacks could not be read (${unread}), so no drift baseline was stored: the member may be a secret of another stack. ${unreadableStacksRemedy(stackName)}`
        );
      }
      return true;
    },
  };
}

/**
 * After the children's records are written: captures the baselines refused for them. Returns the
 * record's etag after the save, or `expectedEtag` when nothing was saved.
 */
export async function captureAfterChildren(
  stack: ImportedStack,
  capture: CaptureArgs,
  only: ReadonlySet<string>,
  expectedEtag: string
): Promise<string> {
  if (only.size === 0) return expectedEtag;
  const [state, registry, logger, refusals, rebuilt, reconcile, existing] = capture;
  await captureObservedForImportedResources(
    state,
    registry,
    logger,
    refusals,
    rebuilt,
    reconcile,
    existing,
    { ...(await captureOptionsFor(stack, state, false)), only }
  );
  return stack.stateBackend.saveState(stack.stackName, stack.region, state, { expectedEtag });
}
