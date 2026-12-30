import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { effectiveDeletionPolicy } from '../../provisioning/final-snapshot.js';
import type { ResourceState } from '../../types/state.js';
import type { LeftLiveReaderCopy } from '../../types/rollback-journal.js';
import { mergedLeftLiveCopies } from '../../types/rollback-journal-left-live-reads.js';
import { newerLeftLiveCopies } from './left-live-reads.js';
import { classifyRollbackOp, deepEqual } from './plan.js';
import { stringDependencies } from './replay-completed-settle.js';
import { shownLogicalId } from './messages.js';
import {
  withMovedDependencyValues,
  withRevisionReaderProperties,
  type RevisionMoves,
} from './revision-readers.js';
import { replayRunOperations, replayRunView } from './replay-view.js';
import { classifyFailedOp } from './plan/failed-ops.js';
import { isReplacementOp, movedIdLeftForCleanup } from './plan/classify.js';
import { heldBehind, orphanedReplacements } from './unrestored-replacements.js';
import type {
  CompletedOperation,
  FailedOpActionKind,
  FailedOperation,
  RollbackActionKind,
} from './types.js';

export const ROLLBACK_SEGMENT_READ_BY_NEWER = 'ROLLBACK_SEGMENT_READ_BY_NEWER';

/**
 * Verdicts that leave the record as the older deploy left it. A `revert` does only while nothing
 * it reads is under `--orphan`: a reader held behind an orphaned copy (#9401) keeps it as it is.
 */
const OWNING_VERDICTS: ReadonlySet<string> = new Set([
  'revert',
  'restore-policies',
  'skip-already-done',
]);

/**
 * What each verdict does to the record's resource. `drop` moves off a copy (a delete or a
 * reversal), which an `--orphan` hold keeps; `change` alters it in place, which no hold stops.
 * An orphan, a skip or an unrecoverable delete leaves AWS as it is; a refusal raises its own error.
 */
type Act = 'drop' | 'change' | 'none';
const ACT: Readonly<Record<RollbackActionKind | FailedOpActionKind, Act>> = {
  delete: 'drop',
  'delete-with-final-snapshot': 'drop',
  'orphan-retain': 'none',
  'orphan-flag': 'none',
  revert: 'change',
  'restore-policies': 'change',
  'reverse-replacement': 'drop',
  'reverse-replacement-readopt': 'drop',
  'skip-already-done': 'none',
  'skip-mismatch': 'none',
  'skip-absent': 'none',
  'refuse-replacement-routing': 'none',
  'refuse-stale-update': 'none',
  'unrecoverable-delete': 'none',
  'revert-failed-update': 'change',
  'delete-failed-create': 'drop',
  'delete-failed-create-with-final-snapshot': 'drop',
  'orphan-failed-create-retain': 'none',
  'skip-failed-unknown': 'none',
  'skip-failed-noop': 'none',
  'skip-failed-replaced-deleted': 'none',
  'recreate-failed-replaced-deleted': 'drop',
  'skip-failed-superseded': 'none',
  'skip-failed-mismatch': 'none',
  'skip-failed-absent': 'none',
  'skip-failed-type-change': 'none',
};

export interface NewerReaderHit {
  /** The record a newer segment's deploy wrote. */
  reader: string;
  /** The id this segment's rollback acts on, which `reader` reaches. */
  target: string;
  /** Set when `reader` is a copy a newer segment's rollback left in AWS and state names nowhere. */
  copy?: { physicalId: string; resourceType: string };
  /** Set when `reader` is `target`, whose newer failed update this run leaves as AWS holds it. */
  failed?: true;
}

/**
 * Before a segment runs: a record a newer segment's deploy wrote that this segment does not leave
 * as the older deploy left it may still read that deploy's copies, so nothing it depends on may be
 * acted on here. Verdicts are the run's own (`replay-view.ts`); where one cannot be predicted the
 * check takes the refusing side.
 */
export function newerReaderHit(args: {
  /** As journaled: the run's view maps them as the replay does. */
  operations: readonly CompletedOperation[];
  /** The failed ops this segment's passes replay. */
  failedOperations: readonly FailedOperation[];
  stateResources: Record<string, ResourceState>;
  newerIds: ReadonlySet<string>;
  orphanLogicalIds: ReadonlySet<string>;
  moves: RevisionMoves;
  /** This run's `--orphan` readers (`orphanReaders`): what each reads every segment holds. */
  orphanedReaders?: ReadonlyMap<string, ReadonlySet<string>>;
  /** The copies a policy left live that this segment must not change the reads of (`copiesBeside`). */
  leftLive?: readonly LeftLiveReaderCopy[];
  /**
   * The newer failed ops this run leaves as AWS holds them (`failedNewerOf`), with what each one's
   * template read: AWS may hold those reads, whatever the record says (#9838).
   */
  failedNewer?: ReadonlyMap<string, readonly string[]>;
}): NewerReaderHit | undefined {
  const { stateResources } = args;
  const leftLive = args.leftLive ?? [];
  if (args.newerIds.size === 0 && leftLive.length === 0) return undefined;
  // Listed copies matter only when a step notes a re-created copy, which classifying never does.
  const view = replayRunView(args.moves, () => []);
  const operations = replayRunOperations(args.operations, stateResources, view);
  const orphans = new Set(args.orphanLogicalIds);
  const verdictOf = (op: CompletedOperation): RollbackActionKind =>
    classifyRollbackOp(withRevisionReaderProperties(op, args.moves), stateResources, orphans, view);
  const owned = (id: string): boolean =>
    operations.some((op) => {
      if (op.logicalId !== id) return false;
      const verdict = verdictOf(op);
      if (!OWNING_VERDICTS.has(verdict)) return false;
      if (verdict === 'revert') {
        return !stringDependencies(op.previousState?.dependencies).some((dep) => orphans.has(dep));
      }
      // Only a record still as this segment leaves it: a later deploy may have changed it since.
      const current = stateResources[id];
      return (
        current !== undefined &&
        op.previousState !== undefined &&
        deepEqual(
          withMovedDependencyValues(current, current.properties, args.moves),
          withMovedDependencyValues(current, op.previousState.properties, args.moves)
        )
      );
    });
  const acting = new Map<string, Exclude<Act, 'none'>>();
  // What a copy outside state may read: any act that sends AWS a call (a policy restore sends none).
  const sending = new Set<string>();
  // The ids an op of this segment sends a call for. A revert reading an `--orphan` copy waits.
  const sent = new Set<string>();
  const note = (id: string, act: Act, sends = act !== 'none', waits = false) => {
    if (act !== 'none') acting.set(id, acting.get(id) === 'change' ? 'change' : act);
    if (sends) sending.add(id);
    if (sends && !waits) sent.add(id);
  };
  // A revert naming the old copy of an `--orphan`ed replacement waits, as the replay's (#9401).
  const unrestored = orphanedReplacements(args.operations, stateResources, orphans);
  const waitsBehind = (op: CompletedOperation | FailedOperation): boolean =>
    heldBehind(op.previousState, op.logicalId, unrestored) !== undefined;
  // A create's drop an `--orphan` reader holds keeps the copy and its record; a replacement's
  // still moves the record back to the old copy.
  const heldDrops = new Set(
    [...(args.orphanedReaders ?? [])].flatMap(([reader, held]) =>
      [...held].filter((id) => id !== reader)
    )
  );
  for (const op of operations) {
    const verdict = verdictOf(op);
    const waits =
      (op.changeType === 'CREATE' && ACT[verdict] === 'drop' && heldDrops.has(op.logicalId)) ||
      waitsBehind(op);
    note(
      op.logicalId,
      ACT[verdict],
      ACT[verdict] !== 'none' && verdict !== 'restore-policies',
      waits
    );
  }
  // The failed-op pass takes no `--orphan` hold: its drop counts as a change, which none stops.
  for (const op of args.failedOperations) {
    const act = ACT[classifyFailedOp(op, stateResources, args.failedOperations, args.moves)];
    const kind = act === 'drop' ? 'change' : act;
    note(op.logicalId, kind, kind !== 'none', waitsBehind(op));
  }
  // A record reading an id any op of this segment names may be sent a repoint, which no op
  // journals and no verdict predicts (a re-create, a reversal a re-run finds done): every one.
  const named = new Set([...operations, ...args.failedOperations].map((op) => op.logicalId));
  for (const [id, record] of Object.entries(stateResources)) {
    if (stringDependencies(record.dependencies).some((dep) => named.has(dep))) sending.add(id);
  }
  // A held drop of a record that reads an id a replacement's op moves still repoints it to the
  // copy the rollback keeps (#9838): a change under an `--orphan` reader, which no hold stops.
  const failedNewer = args.failedNewer ?? new Map<string, readonly string[]>();
  // What a record reads: its dependencies, and a newer failed update's template reads.
  const readsOfRecord = (id: string): string[] => [
    ...new Set([
      ...stringDependencies(stateResources[id]?.dependencies),
      ...(failedNewer.get(id) ?? []),
    ]),
  ];
  // An `--orphan` id, an op this segment leaves, or a revert held behind one moves nothing.
  const moved = new Set([
    ...operations
      .filter((op) => op.wasReplaced === true || isReplacementOp(op))
      .filter((op) => ACT[verdictOf(op)] !== 'none' && !waitsBehind(op))
      .map((op) => op.logicalId),
    ...args.failedOperations
      .filter((op) => op.replacedPhysicalId !== undefined && !waitsBehind(op))
      .map((op) => op.logicalId),
  ]);
  for (const id of orphans) moved.delete(id);
  // A held create, or a revert held behind an `--orphan`ed replacement, keeps its record on the new
  // copy, which a repoint then changes; a held replacement's record goes back to the old copy.
  const keepsRecord = new Set(
    operations
      .filter((op) => op.changeType === 'CREATE' || waitsBehind(op))
      .map((op) => op.logicalId)
  );
  const repointed = (id: string): boolean =>
    keepsRecord.has(id) &&
    stringDependencies(stateResources[id]?.dependencies).some(
      (dep) => dep !== id && moved.has(dep)
    );
  // A copy a template's policy kept, which no deploy or destroy will touch again, reads by id
  // whatever this segment's ops would move or change: none of it may change here. Unknown reads
  // may be any.
  for (const copy of [...leftLive].sort((a, b) => (a.physicalId < b.physicalId ? -1 : 1))) {
    const reads = copy.readsUnknown === true ? [...sending] : (copy.reads ?? []);
    const target = [...reads].sort().find((id) => id !== copy.logicalId && sending.has(id));
    if (target !== undefined) {
      return {
        reader: copy.logicalId,
        target,
        copy: { physicalId: copy.physicalId, resourceType: copy.resourceType },
      };
    }
  }
  if (acting.size === 0 || args.newerIds.size === 0) return undefined;
  // Without `--revert-failed` the run keeps a newer failed update as AWS holds it: an older
  // segment's call on that resource would revert it silently.
  for (const id of [...failedNewer.keys()].sort()) {
    if (Object.hasOwn(stateResources, id) && sent.has(id)) {
      return { reader: id, target: id, failed: true };
    }
  }
  // `orphanReaders` keeps a copy from being dropped, never from a change: an `--orphan` reader is
  // left out only while every act on what it reads here is a drop the run holds.
  const heldForOrphan = (id: string): boolean => {
    const held = args.orphanedReaders?.get(id);
    return (
      held !== undefined &&
      readsOfRecord(id).every((dep) => {
        const act = acting.get(dep);
        return act === undefined || (act === 'drop' && held.has(dep) && !repointed(dep));
      })
    );
  };
  // Only through records a newer deploy wrote and this segment leaves: any other record is the
  // older deploy's, whose own dependencies this segment's ordering already serves.
  const unowned = new Set(
    [...args.newerIds].filter(
      (id) =>
        Object.hasOwn(stateResources, id) &&
        !heldForOrphan(id) &&
        // A failed update's record says nothing of what AWS holds.
        (failedNewer.has(id) || !owned(id))
    )
  );
  const reachedFrom = new Map<string, string>();
  const queue: string[] = [];
  for (const id of [...unowned].sort()) {
    reachedFrom.set(id, id);
    queue.push(id);
  }
  while (queue.length > 0) {
    const id = queue.shift()!;
    const reader = reachedFrom.get(id)!;
    for (const dep of readsOfRecord(id)) {
      if (dep !== reader && acting.has(dep)) return { reader, target: dep };
      if (!unowned.has(dep) || reachedFrom.has(dep)) continue;
      reachedFrom.set(dep, reader);
      queue.push(dep);
    }
  }
  return undefined;
}

/**
 * The copies a policy left live that `segment`'s rollback must not change the reads of: those the
 * journal holds on it or a newer segment, those this run saved as a newer one left (`host`'s), and
 * `kept`, the ones a plan predicts newer segments leave.
 */
export function copiesBeside(
  host: object | undefined,
  journal: Parameters<typeof newerLeftLiveCopies>[1],
  segment: { readonly timestamp: number; readonly runId?: string | undefined },
  kept: readonly LeftLiveReaderCopy[] = []
): { leftLive: LeftLiveReaderCopy[] } {
  return { leftLive: [...newerLeftLiveCopies(host, journal, segment), ...kept] };
}

/** As a pop carries them: `segment`'s copies onto the next older of `segments`, for its checks. */
export function carryCopiesDown(
  segments: readonly { leftLiveCopies?: LeftLiveReaderCopy[] | undefined }[],
  segment: { readonly leftLiveCopies?: readonly LeftLiveReaderCopy[] | undefined }
): void {
  const older = segments.at(-1);
  if (older !== undefined && segment.leftLiveCopies !== undefined) {
    older.leftLiveCopies = mergedLeftLiveCopies(older.leftLiveCopies, segment.leftLiveCopies);
  }
}

/** An id no AWS record carries, as no copy's needle can match it, for a copy of unknown id. */
const unknownCopy = (logicalId: string): string => `(unknown copy of ${logicalId})`;

const readsOf = (op: { readonly reads?: readonly string[] | undefined }) =>
  Array.isArray(op.reads) ? { reads: [...op.reads] } : { readsUnknown: true as const };

/**
 * What `segments`' runs may keep by a template policy: their `DeletionPolicy: Retain` failed
 * creates, and the new copies of their replacements whose record keeps them on a reversal.
 */
export function newerRetainedCreates(
  segments: readonly {
    readonly operations?: readonly CompletedOperation[] | undefined;
    readonly failedOperations?: readonly FailedOperation[] | undefined;
  }[],
  /** The views whose record may carry the policy: the plan's start, before any restore, among them. */
  views: readonly Record<string, ResourceState>[] = []
): LeftLiveReaderCopy[] {
  // Any view's record that says so: a restore in the plan's view may have replaced the new copy's.
  const policies = (op: CompletedOperation): Set<unknown> =>
    new Set([
      ...views.map((view) =>
        Object.hasOwn(view, op.logicalId) ? view[op.logicalId]!.updateReplacePolicy : undefined
      ),
    ]);
  return segments.flatMap((segment) => [
    ...(segment.operations ?? [])
      .filter((op) => {
        const policy = policies(op);
        // A reversal keeps a new copy only by Retain; a custom resource's moved-off id by Snapshot too.
        return (
          // A re-create CloudFormation applies in place is reverted in place: no copy is kept.
          (policy.has('Retain') && isReplacementOp(op) && op.cfnUpdatesInPlace !== true) ||
          ((policy.has('Retain') || policy.has('Snapshot')) && movedIdLeftForCleanup(op))
        );
      })
      .map((op) => ({
        logicalId: op.logicalId,
        physicalId: op.physicalId ?? unknownCopy(op.logicalId),
        resourceType: op.resourceType,
        ...readsOf(op),
      })),
    ...(segment.failedOperations ?? [])
      .filter(
        (op) =>
          op.changeType === 'CREATE' &&
          effectiveDeletionPolicy(op.resourceType, op.deletionPolicy, op.attemptedProperties) ===
            'Retain'
      )
      .map((op) => ({
        logicalId: op.logicalId,
        physicalId: op.physicalId ?? unknownCopy(op.logicalId),
        resourceType: op.resourceType,
        ...readsOf(op),
      })),
  ]);
}

export function newerReaderRefusal(
  hit: NewerReaderHit,
  stackName: string,
  nestedChild: boolean
): CdkdError {
  if (hit.failed === true) return failedNewerRefusal(hit.reader, stackName, nestedChild);
  const reader =
    hit.copy === undefined
      ? safeMsg`${shownLogicalId(hit.reader)}, which a newer deploy wrote and its rollback left in state, depends on ${shownLogicalId(hit.target)}, which this segment's rollback would change while that newer resource may still read what the newer deploy left. `
      : safeMsg`the copy of ${shownLogicalId(hit.reader)} at ${displayPhysicalId(hit.copy.resourceType, hit.copy.physicalId)}, which a newer segment's rollback left in AWS and cdkd no longer manages, reads ${shownLogicalId(hit.target)}, which this segment's rollback would change. `;
  return markNonRetryable(
    new CdkdError(
      `Not rolling back this journal segment: ${reader}` +
        `Nothing was changed, and no older segment was replayed. ` +
        (nestedChild
          ? `Re-deploy the top-level stack to converge it; its success sets the journal aside.`
          : safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`')} to converge ` +
            `the stack; its success sets the journal aside.`),
      ROLLBACK_SEGMENT_READ_BY_NEWER
    )
  );
}

function failedNewerRefusal(id: string, stackName: string, nestedChild: boolean): CdkdError {
  return markNonRetryable(
    new CdkdError(
      safeMsg`Not rolling back this journal segment: a newer deploy's update of ${shownLogicalId(id)} failed, and this rollback leaves it as AWS holds it, but this segment's rollback would change ${shownLogicalId(id)} again, silently undoing what AWS kept of that update. ` +
        `Nothing was changed, and no older segment was replayed. ` +
        (nestedChild
          ? `Re-run the top-level stack's rollback with --revert-failed to revert that update first, or re-deploy the top-level stack; its success sets the journal aside.`
          : safeMsg`Run ${proseQuoted(cdkdRemedy('cdkd rollback', stackName, '--revert-failed'), '`')} to revert that update first, or ${proseQuoted(cdkdRemedy('cdkd deploy', stackName), '`')} to converge the stack.`),
      ROLLBACK_SEGMENT_READ_BY_NEWER
    )
  );
}
