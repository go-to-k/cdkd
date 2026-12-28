import { type ReadResource, withEarlierBaselines } from '../provisioning/last-good-baseline.js';
import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import type { ResourceState, StackState } from '../types/state.js';
import type { CcCreateHistory } from './cc-create-keys.js';
import { journaledBaselines } from './deploy-engine/journaled-baseline.js';

type Stamps = Partial<Pick<StackState, 'supersededJournalSegments' | 'lastModified'>>;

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
  return withEarlierBaselines(
    async (resource) => journaledRecordOf(resource, state, (await (loaded ??= load()))?.segments),
    fn
  );
}

/** For a replay: the records it restores hold what the ones it replaces lost. */
export function withReplayedBaselines<T>(
  ops: readonly { logicalId: string; previousState?: ResourceState | undefined }[],
  history: CcCreateHistory | undefined,
  fn: () => T
): T {
  return withEarlierBaselines(
    (resource) =>
      ops.find(
        ({ logicalId, previousState: before }) =>
          logicalId === resource.logicalId &&
          before?.physicalId === resource.physicalId &&
          before.observedProperties !== undefined
      )?.previousState ?? journaledRecordOf(resource, history?.state, history?.segments),
    fn
  );
}
