import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../retryable-errors.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { safeMsg } from '../../utils/display-safe.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import { effectiveDeletionPolicy } from '../../provisioning/final-snapshot.js';
import type { ResourceState } from '../../types/state.js';
import type { LeftLiveRead, LeftLiveReaderCopy } from '../../types/rollback-journal.js';
import { mergedLeftLiveCopies } from '../../types/rollback-journal-left-live-reads.js';
import { restoredFingerprint } from '../../state/newer-ids.js';
import { isCopy } from './moved-id-readers.js';
import { leftLiveReadersOf } from './replay-moved-id-cleanup.js';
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

/** The verdicts that undo what this segment's deploy did to a record: its own action on it. */
const UNDOING: ReadonlySet<string> = new Set([
  'revert',
  'reverse-replacement',
  'reverse-replacement-readopt',
  'delete',
  'delete-with-final-snapshot',
]);

/** A copy of a logical id state or the journal knows beside its record. */
export interface ListedCopy {
  readonly logicalId: string;
  readonly state: {
    readonly physicalId?: unknown;
    readonly resourceType?: unknown;
    readonly properties?: unknown;
  };
}

export interface NewerReaderHit {
  /** The record a newer segment's deploy wrote. */
  reader: string;
  /** The id this segment's rollback acts on, which `reader` reaches. */
  target: string;
  /** Set when `reader` reaches `target` only through what it reads. */
  through?: true;
  /** Set when `reader` is a copy a newer segment's rollback left in AWS and state names nowhere. */
  copy?: { physicalId: string; resourceType: string };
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
  /** Every other copy of a logical id state or the journal knows (`copiesBeside`). */
  listedCopies?: readonly ListedCopy[];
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
  // A record exactly as this segment's deploy left it, which this replay's own action undoes, reads
  // nothing a newer deploy made while no other copy of its id is live (#9767). A skip (as of a copy
  // a newer op left in the record, held), a failed op, or a held copy proves nothing, as ids recur; a
  // copy is the same one only by id, type and properties. Where the run holds the act back, the
  // record stays as this segment's deploy left it, as a rollback of that deploy alone leaves it.
  const undoes = (op: CompletedOperation): boolean => UNDOING.has(verdictOf(op));
  const same = (row: ListedCopy, rec: ResourceState | undefined): boolean =>
    rec !== undefined &&
    row.state.physicalId === rec.physicalId &&
    row.state.resourceType === rec.resourceType &&
    deepEqual(row.state.properties, rec.properties);
  // This segment's own ops whose result the record is, by id, type and properties.
  const oursOf = (id: string, record: ResourceState): CompletedOperation[] =>
    args.operations.filter(
      (op) =>
        op.logicalId === id &&
        op.physicalId === record.physicalId &&
        op.resourceType === record.resourceType &&
        op.properties !== undefined &&
        deepEqual(record.properties, op.properties)
    );
  // A record no newer deploy wrote, or one as this segment's deploy wrote it, settled either way (a
  // copy a newer op left is a newer id's).
  const provenIds = new Map<string, boolean>();
  const proven = (id: string): boolean => {
    const known = provenIds.get(id);
    if (known !== undefined) return known;
    const record = stateResources[id];
    const result =
      record !== undefined &&
      typeof record.physicalId === 'string' &&
      restoredFingerprint(record) !== undefined &&
      !args.failedOperations.some((op) => op.logicalId === id) &&
      (!args.newerIds.has(id) || oursOf(id, record).length > 0);
    provenIds.set(id, result);
    return result;
  };
  const forwardResult = (id: string): boolean => {
    const record = stateResources[id];
    const pid = record?.physicalId;
    if (
      record === undefined ||
      typeof pid !== 'string' ||
      restoredFingerprint(record) === undefined
    ) {
      return false;
    }
    if (args.failedOperations.some((op) => op.logicalId === id)) return false;
    if ([...(args.orphanedReaders?.values() ?? [])].some((held) => held.has(id))) return false;
    const ours = oursOf(id, record);
    const run = operations.filter((op) => op.logicalId === id);
    if (ours.length === 0 || !run.every(undoes)) {
      return false;
    }
    // The old copy the reversal takes back, never a held one.
    const taken = ours.flatMap((op) => {
      const old = op.previousState;
      return typeof old?.physicalId === 'string' && view.heldCopy?.(id, old.physicalId) !== true
        ? [old]
        : [];
    });
    return !(args.listedCopies ?? []).some(
      (row) => row.logicalId === id && !same(row, record) && !taken.some((old) => same(row, old))
    );
  };
  const acting = new Map<string, Exclude<Act, 'none'>>();
  // What a copy outside state may read: any act that sends AWS a call (a policy restore sends none).
  const sending = new Set<string>();
  const note = (id: string, act: Act, sends = act !== 'none') => {
    if (act !== 'none') acting.set(id, acting.get(id) === 'change' ? 'change' : act);
    if (sends) sending.add(id);
  };
  for (const op of operations) {
    const verdict = verdictOf(op);
    note(op.logicalId, ACT[verdict], ACT[verdict] !== 'none' && verdict !== 'restore-policies');
  }
  // The failed-op pass takes no `--orphan` hold: its drop counts as a change, which none stops.
  for (const op of args.failedOperations) {
    const act = ACT[classifyFailedOp(op, stateResources, args.failedOperations, args.moves)];
    note(op.logicalId, act === 'drop' ? 'change' : act);
  }
  // A record reading an id any op of this segment names may be sent a repoint, which no op
  // journals and no verdict predicts (a re-create, a reversal a re-run finds done): every one.
  const named = new Set([...operations, ...args.failedOperations].map((op) => op.logicalId));
  for (const [id, record] of Object.entries(stateResources)) {
    if (stringDependencies(record.dependencies).some((dep) => named.has(dep))) sending.add(id);
  }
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
  // `orphanReaders` keeps a copy from being dropped, never from a change: an `--orphan` reader is
  // left out only while every act on what it reads here is a drop the run holds.
  const heldForOrphan = (id: string): boolean => {
    const held = args.orphanedReaders?.get(id);
    return (
      held !== undefined &&
      stringDependencies(stateResources[id]?.dependencies).every((dep) => {
        const act = acting.get(dep);
        return act === undefined || (act === 'drop' && held.has(dep));
      })
    );
  };
  // Only through records a newer deploy wrote and this segment leaves: any other record is the
  // older deploy's, whose own dependencies this segment's ordering already serves.
  const walked = [...args.newerIds].filter(
    (id) => Object.hasOwn(stateResources, id) && !heldForOrphan(id) && !owned(id)
  );
  // Main's verdict: a record refuses where it depends on an id this segment acts on. Exempting a
  // forward record (#9767) overrides that verdict for the whole segment, as main's refusal anywhere
  // kept every read of it safe: so an override needs every record walked to read nothing, through
  // any records, that is acted on here and not proven as this segment's deploy left it.
  const depsOf = (id: string): string[] => stringDependencies(stateResources[id]?.dependencies);
  const ids = walked.sort();
  const direct = (id: string) => depsOf(id).find((dep) => dep !== id && acting.has(dep));
  if (ids.every((id) => direct(id) === undefined)) return undefined;
  for (const id of ids) {
    const target = direct(id);
    if (target !== undefined && !forwardResult(id)) return { reader: id, target };
  }
  for (const id of ids) {
    const seen = new Set([id]);
    const stack = [id];
    while (stack.length > 0) {
      for (const dep of depsOf(stack.pop()!)) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        if (acting.has(dep) && !proven(dep)) {
          return { reader: id, target: dep, ...(!depsOf(id).includes(dep) && { through: true }) };
        }
        stack.push(dep);
      }
    }
  }
  return undefined;
}

/**
 * The copies a policy left live that `segment`'s rollback must not change the reads of: those the
 * journal holds on it or a newer segment, those this run saved as a newer one left (`host`'s), and
 * `kept`, the ones a plan predicts newer segments leave. `listedCopies`: every copy beside the
 * records, `listed` with the rows this run listed and the copies it and the journal left live.
 */
export function copiesBeside(
  host: { readonly supersededResources?: readonly ListedCopy[] | undefined } | undefined,
  journal:
    | {
        readonly segments: readonly {
          readonly timestamp: number;
          readonly runId?: string | undefined;
          readonly leftLiveCopies?: readonly LeftLiveReaderCopy[] | undefined;
          readonly leftLiveReads?: readonly LeftLiveRead[] | undefined;
        }[];
      }
    | undefined,
  segment: { readonly timestamp: number; readonly runId?: string | undefined },
  kept: readonly LeftLiveReaderCopy[] = [],
  /** The rows and orphans state lists, and the orphans this run made. */
  listed: readonly ListedCopy[] = []
): { leftLive: LeftLiveReaderCopy[]; listedCopies: ListedCopy[] } {
  const row = (c: LeftLiveReaderCopy): ListedCopy => ({
    logicalId: c.logicalId,
    state: { physicalId: c.physicalId, resourceType: c.resourceType },
  });
  const segments = journal?.segments ?? [];
  return {
    leftLive: [...newerLeftLiveCopies(host, journal, segment), ...kept],
    listedCopies: [
      ...listed,
      ...(host?.supersededResources ?? []),
      ...segments.flatMap((s) => (s.leftLiveCopies ?? []).map(row)),
      ...segments.flatMap((s) =>
        (s.leftLiveReads ?? []).flatMap((read) => (read.leftBy ?? []).map(row))
      ),
      ...kept.map(row),
      ...(host === undefined
        ? []
        : leftLiveReadersOf(host, false)
            .filter((reader) => isCopy(reader))
            .map((reader) => ({ logicalId: reader.logicalId, state: reader.record }))),
    ],
  };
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
  const reader =
    hit.copy === undefined
      ? safeMsg`${shownLogicalId(hit.reader)}, which a newer deploy wrote and its rollback left in state, depends on ${shownLogicalId(hit.target)}${hit.through === true ? ' through what it reads' : ''}, which this segment's rollback would change while that newer resource may still read what the newer deploy left. `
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
