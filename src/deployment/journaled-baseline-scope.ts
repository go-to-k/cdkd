import type { S3StateBackend } from '../state/s3-state-backend.js';
import { withGuardReadRetry } from './guard-read-retry.js';
import { markNonRetryable } from './retryable-errors/marks.js';
import { type ReadResource, withEarlierBaselines } from '../provisioning/last-good-baseline.js';
import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import type { ResourceState, StackState } from '../types/state.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import type { CcCreateHistory } from './cc-create-keys.js';
import { journaledBaselines } from './deploy-engine/journaled-baseline.js';

type Records = Readonly<Record<string, ResourceState>>;
type Stamps = Partial<Pick<StackState, 'resources' | 'supersededJournalSegments' | 'lastModified'>>;

function journaledRecordOf(
  { logicalId, physicalId, resourceType }: ReadResource,
  state: Stamps | CcCreateHistory['state'],
  segments: CcCreateHistory['segments']
): ResourceState | undefined {
  const record = { physicalId, resourceType, properties: {}, attributes: {}, dependencies: [] };
  return journaledBaselines({ ...state, resources: { [logicalId]: record } }, segments).found.get(
    logicalId
  )?.record;
}

/** The record of the same AWS resource, under its own logical id or else another one. */
function recordOf(
  records: Records | undefined,
  { logicalId, physicalId, resourceType }: ReadResource
): readonly [string, ResourceState] | undefined {
  const same = Object.entries(records ?? {}).filter(
    ([, record]) => record?.physicalId === physicalId && record.resourceType === resourceType
  );
  return same.find(([id]) => id === logicalId) ?? same[0];
}

/** The `load` of {@link withJournaledBaselines}: it keeps the first answer, so a throttle must not be it. */
export function loadJournalRetryingThrottles(
  stateBackend: Pick<S3StateBackend, 'loadRollbackJournal'>,
  stackName: string,
  region: string
): ReturnType<S3StateBackend['loadRollbackJournal']> {
  return withGuardReadRetry(
    () => stateBackend.loadRollbackJournal(stackName, region),
    'rollback journal',
    { silent: true }
  );
}

/**
 * For a command that does not load the journal itself: `load` runs at most once, and only when AWS
 * left a required property out of the read of a resource whose record has no baseline.
 */
export function withJournaledBaselines<T>(
  state: Stamps,
  load: () => Promise<{ segments: readonly RollbackJournalSegment[] } | null>,
  fn: () => T
): T {
  let loaded: ReturnType<typeof load> | undefined;
  return withEarlierBaselines(async (resource) => {
    const [logicalId, record] = recordOf(state.resources, resource) ?? [resource.logicalId];
    if (record?.observedProperties !== undefined) return record;
    const journal = await (loaded ??= load().catch((error: unknown) => {
      // `load` has retried: a caller retrying its resource read would only wait for the same answer.
      throw markNonRetryable(
        new Error(
          `the stack's rollback journal, which may hold what this resource last looked like, could not be read (${describeAwsFailure(error).summary})`,
          { cause: error }
        )
      );
    }));
    return journaledRecordOf({ ...resource, logicalId }, state, journal?.segments);
  }, fn);
}

/** For a replay: the current records, then the ones it restores, then older segments. */
export function withReplayedBaselines<T>(
  ops: readonly { logicalId: string; previousState?: ResourceState | undefined }[],
  current: Records,
  history: CcCreateHistory | undefined,
  fn: () => T
): T {
  return withEarlierBaselines((resource) => {
    const [, record] = recordOf(current, resource) ?? [];
    if (record?.observedProperties !== undefined) return record;
    return (
      ops.find(
        ({ logicalId, previousState: before }) =>
          logicalId === resource.logicalId &&
          before?.physicalId === resource.physicalId &&
          before.observedProperties !== undefined
      )?.previousState ?? journaledRecordOf(resource, history?.state, history?.segments)
    );
  }, fn);
}
