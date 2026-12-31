import type {
  ResourceState,
  StackOrphanRecord,
  StackState,
  SupersededResourceRecord,
} from '../../types/state.js';
import {
  mergedLeftLiveCopies,
  mergedLeftLiveReads,
  type JournalEvidence,
  type LeftLiveRead,
  type LeftLiveReaderCopy,
} from '../../types/rollback-journal.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { asIsMessage, displaySafe, safeMsg } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import { leftLiveCopiesOf, leftLiveReadersOf, leftLiveReadsOf } from './replay-moved-id-cleanup.js';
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
  ): Promise<boolean | void>;
}

/** How `cdkd rollback` stops (a declined rewrite) when the reads did not save: `[true, reason, remedy]`. */
export const LEFT_LIVE_UNSAVED: [true, string, string] = [
  true,
  'it could not save to the rollback journal which resources it left in AWS and what they still read (see the warning above)',
  're-run the rollback once the state bucket accepts writes',
];

/** A copy left in AWS that state no longer names: cdkd does not manage it any more. */
export function unmanagedCopyLine(copy: LeftLiveReaderCopy): string {
  return safeMsg`${copy.logicalId} (${copy.resourceType}) ${displayPhysicalId(copy.resourceType, copy.physicalId)} stays in AWS and is no longer managed by cdkd: no deploy or destroy deletes it, as with a CloudFormation Retain. While this rollback journal lasts, no older segment changes what it reads. Delete it by hand once nothing needs it.`;
}

/** The copies this run saved for `host`: each went onto a segment older than the one that left it. */
const savedCopiesByHost = new WeakMap<object, LeftLiveReaderCopy[]>();

type SegmentRef = { readonly timestamp: number; readonly runId?: string | undefined };

interface JournalKept {
  /** The rows and orphans state already keeps, each naming its copy. */
  listed(): readonly Pick<SupersededResourceRecord, 'logicalId' | 'state'>[];
  /** Whether `segment` is the journal's oldest: its removal removes the journal, copies too. */
  oldest(segment: SegmentRef): boolean;
}

export function journalKept(
  base: {
    readonly orphans?: readonly StackOrphanRecord[] | undefined;
    readonly supersededResources?: readonly SupersededResourceRecord[] | undefined;
  },
  minted: readonly StackOrphanRecord[],
  journal: () => { readonly segments: readonly SegmentRef[] } | null | undefined
): JournalKept {
  return {
    listed: () => [...(base.supersededResources ?? []), ...(base.orphans ?? []), ...minted],
    oldest: (s) => {
      const first = journal()?.segments[0];
      return first !== undefined && first.timestamp === s.timestamp && first.runId === s.runId;
    },
  };
}

const sameKey = (a: SegmentRef, b: SegmentRef): boolean =>
  a.timestamp === b.timestamp && a.runId === b.runId;

/**
 * The copies left live that `segment`'s rollback must not change the reads of: those on it or on a
 * newer segment (a pop carries them down), and those this run saved as a newer segment left.
 */
export function newerLeftLiveCopies(
  host: object | undefined,
  journal:
    | {
        readonly segments: readonly (SegmentRef & {
          readonly leftLiveCopies?: readonly LeftLiveReaderCopy[] | undefined;
        })[];
      }
    | undefined,
  segment: SegmentRef
): LeftLiveReaderCopy[] {
  const segments = journal?.segments ?? [];
  const at = segments.findIndex((s) => sameKey(s, segment));
  return mergedLeftLiveCopies(
    ...segments.slice(Math.max(at, 0)).map((s) => s.leftLiveCopies),
    host === undefined ? [] : savedCopiesByHost.get(host)
  );
}

const sameCopy = (a: LeftLiveReaderCopy, b: LeftLiveReaderCopy): boolean =>
  a.logicalId === b.logicalId && a.physicalId === b.physicalId && a.resourceType === b.resourceType;

/** The copies of `copies` that `saved` does not already hold as they are. */
export function unsavedCopies(
  saved: readonly LeftLiveReaderCopy[],
  copies: readonly LeftLiveReaderCopy[]
): LeftLiveReaderCopy[] {
  const held = JSON.stringify(mergedLeftLiveCopies(saved));
  return copies.filter((copy) => JSON.stringify(mergedLeftLiveCopies(saved, [copy])) !== held);
}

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
  logger: { warn(line: string): void },
  host?: object
): {
  /** The segment the next writes go to, with what it held when loaded. */
  at(segment: JournalSegmentKey & { leftLiveReads?: readonly LeftLiveRead[] }): void;
  /** `false` when the journal did not take them; `copies` go onto the segment below `at`'s. */
  write(reads: readonly LeftLiveRead[], copies?: readonly LeftLiveReaderCopy[]): Promise<boolean>;
  held(): LeftLiveRead[];
  /** The copies this writer saved. */
  savedCopies(): LeftLiveReaderCopy[];
} {
  let at: JournalSegmentKey | undefined;
  let held: LeftLiveRead[] = [];
  // What this writer saved onto the journal: the journal keeps them as long as it lives.
  let heldCopies: LeftLiveReaderCopy[] = [];
  // What it last sent: a copy no older segment took is not sent again at each step.
  let sentCopies: LeftLiveReaderCopy[] = [];
  return {
    at: (segment) => {
      const { timestamp, runId } = segment;
      at = { timestamp, ...(typeof runId === 'string' && { runId }) };
      held = mergedLeftLiveReads(segment.leftLiveReads);
    },
    held: () => held,
    savedCopies: () => heldCopies,
    write: async (reads, copies = []) => {
      const merged = mergedLeftLiveReads(held, reads);
      const mergedCopies = mergedLeftLiveCopies(heldCopies, copies);
      const newCopies =
        JSON.stringify(mergedLeftLiveCopies(sentCopies, copies)) !== JSON.stringify(sentCopies);
      if (at === undefined || (JSON.stringify(merged) === JSON.stringify(held) && !newCopies)) {
        return true;
      }
      try {
        const placed = await backend.addRollbackJournalEvidence(
          stackName,
          region,
          { leftLiveReads: merged, ...(newCopies && { leftLiveCopies: mergedCopies }) },
          at
        );
        held = merged;
        sentCopies = mergedLeftLiveCopies(sentCopies, mergedCopies);
        // No older segment to hold them: none is saved, and the pop is handed them.
        if (placed === false) return true;
        if (newCopies) {
          for (const copy of mergedCopies.filter((c) => !heldCopies.some((h) => sameCopy(h, c)))) {
            logger.warn(unmanagedCopyLine(copy));
          }
        }
        heldCopies = mergedCopies;
        if (host !== undefined && newCopies) {
          savedCopiesByHost.set(
            host,
            mergedLeftLiveCopies(savedCopiesByHost.get(host), mergedCopies)
          );
        }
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
    /** What the run's journal and state keep beside the records (`journalKept`). */
    kept?: JournalKept;
  },
  declined: () => boolean,
  onUnsaved: () => void
): EvidenceSaver & {
  saveReads(leaving?: boolean | ((logicalId: string) => boolean)): Promise<boolean>;
} {
  const writer = leftLiveReadsWriter(backend, run.stackName, run.region, run.logger, run.host);
  let target: JournalSegmentKey | undefined;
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
          ),
          // A seed's at its entry's leave, as until then a re-run seeds it again; a step's at once.
          target !== undefined && run.kept?.oldest(target) === true
            ? []
            : leftLiveCopiesOf(
                leftLiveReadersOf(run.host),
                run.stateResources,
                [...supersededResourcesOf(run.host), ...(run.kept?.listed() ?? [])],
                leaving
              )
        );
  return {
    ...evidence,
    saveReads,
    replaying: (moves, segment) => {
      evidence.replaying(moves, segment);
      target = segment as JournalSegmentKey;
      writer.at(segment as JournalSegmentKey & { leftLiveReads?: readonly LeftLiveRead[] });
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
