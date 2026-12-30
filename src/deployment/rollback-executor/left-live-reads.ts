import type { ResourceState, StackState } from '../../types/state.js';
import {
  mergedLeftLiveReads,
  type JournalEvidence,
  type LeftLiveRead,
} from '../../types/rollback-journal.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { asIsMessage, displaySafe, safeMsg } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import { leftLiveReadersOf, leftLiveReadsOf } from './replay-moved-id-cleanup.js';
import { supersededResourcesOf } from '../superseded-resources.js';
import type { JournalSegmentKey } from './evidence-types.js';
import type { recreatedCopiesSaver } from './revision-readers.js';

type EvidenceSaver = ReturnType<typeof recreatedCopiesSaver>;

interface EvidenceBackend {
  addRollbackJournalEvidence(
    stackName: string,
    region: string,
    evidence: JournalEvidence,
    segment?: JournalSegmentKey
  ): Promise<void>;
}

/** How `cdkd rollback` stops (a declined rewrite) when the reads did not save: `[true, reason, remedy]`. */
export const LEFT_LIVE_UNSAVED: [true, string, string] = [
  true,
  'it could not save to the rollback journal which resources it left in AWS and what they still read (see the warning above)',
  're-run the rollback once the state bucket accepts writes',
];

export function leftLiveReadsUnsavedLine(errorText: string): string {
  return safeMsg`Could not save to the rollback journal which resources this rollback left in AWS and what they still read: ${asIsMessage(errorText)}. If the rollback stops before it finishes, a re-run does not know them and may delete what they read.`;
}

/**
 * Adds `reads` to the segment `at` names when it lacks one: the backend unions them, so a read a
 * later revert made stale stays until the segment is removed. Never throws.
 */
export function leftLiveReadsWriter(
  backend: EvidenceBackend,
  stackName: string,
  region: string,
  logger: { warn(line: string): void }
): {
  /** The segment the next writes go to, with what it held when loaded. */
  at(segment: JournalSegmentKey & { leftLiveReads?: readonly LeftLiveRead[] }): void;
  /** `false` when the journal did not take them. */
  write(reads: readonly LeftLiveRead[]): Promise<boolean>;
  held(): LeftLiveRead[];
} {
  let at: JournalSegmentKey | undefined;
  let held: LeftLiveRead[] = [];
  return {
    at: (segment) => {
      const { timestamp, runId } = segment;
      at = { timestamp, ...(typeof runId === 'string' && { runId }) };
      held = mergedLeftLiveReads(segment.leftLiveReads);
    },
    held: () => held,
    write: async (reads) => {
      const merged = mergedLeftLiveReads(held, reads);
      if (at === undefined || JSON.stringify(merged) === JSON.stringify(held)) return true;
      try {
        await backend.addRollbackJournalEvidence(stackName, region, { leftLiveReads: merged }, at);
        held = merged;
        return true;
      } catch (error) {
        logger.warn(leftLiveReadsUnsavedLine(displaySafe(describeAwsFailure(error).detail)));
        return false;
      }
    },
  };
}

/**
 * `evidence`, also saving on the segment it replays what the run left live: before each state save
 * (unsaved, `onUnsaved` must stop that save: it may drop the record that was the only other note),
 * before a failed op leaves the journal (`saveReads`), and before the pop or drop that carries it
 * onto the older segment, which does not proceed without it.
 */
export function withLeftLiveReads(
  evidence: EvidenceSaver,
  backend: EvidenceBackend,
  run: {
    stackName: string;
    region: string;
    logger: { warn(line: string): void };
    host: Pick<StackState, 'supersededResources'>;
    stateResources: Record<string, ResourceState>;
  },
  declined: () => boolean,
  onUnsaved: () => void
): EvidenceSaver & {
  saveReads(leaving?: boolean | ((logicalId: string) => boolean)): Promise<boolean>;
} {
  const writer = leftLiveReadsWriter(backend, run.stackName, run.region, run.logger);
  const saveReads = (
    leaving: boolean | ((logicalId: string) => boolean) = false
  ): Promise<boolean> =>
    declined()
      ? Promise.resolve(true)
      : writer.write(
          leftLiveReadsOf(
            leftLiveReadersOf(run.host),
            run.stateResources,
            supersededResourcesOf(run.host),
            leaving
          )
        );
  return {
    ...evidence,
    saveReads,
    replaying: (moves, target) => {
      evidence.replaying(moves, target);
      writer.at(target as JournalSegmentKey & { leftLiveReads?: readonly LeftLiveRead[] });
    },
    save: async () => {
      const saved = await evidence.save();
      if (!(await saveReads())) onUnsaved();
      return saved;
    },
    markLeft: async (...args) => (await saveReads(true)) && evidence.markLeft(...args),
    pop: async (...args) => {
      if (!(await saveReads(true))) {
        throw new CdkdError(
          safeMsg`The rollback of ${run.stackName} stopped before removing a journal segment: it could not save which resources it left in AWS and what they still read (see the warning above). Re-run it once the state bucket accepts writes.`,
          'ROLLBACK_LEFT_LIVE_UNSAVED'
        );
      }
      await evidence.pop(...args);
    },
  };
}
