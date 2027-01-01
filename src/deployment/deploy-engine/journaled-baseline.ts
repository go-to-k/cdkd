import type { RollbackJournalSegment } from '../../types/rollback-journal.js';
import { splitImportedOps } from '../../types/rollback-journal.js';
import type { ResourceState, StackState } from '../../types/state.js';
import { FsxRouteHistory } from '../../provisioning/fsx-route-tables.js';
import {
  isSegmentSupersededBySuccess,
  supersededJournalSegmentsOf,
} from '../../types/state/superseded-journal-segments.js';
import { mayRepeatFromJournal } from './earlier-secrets.js';
import { deepEqualJsonValue } from '../secret-redaction/redact-path/json-equality.js';

/** A failed deploy saves the state again right after its journal; a deploy after it saves later. */
const SAME_DEPLOY_SAVES_WITHIN_MS = 10_000;

export interface JournaledBaseline {
  record: ResourceState;
  /** What the resource was sent or held after it: a key one of them changed is no longer its own. */
  later: readonly Record<string, unknown>[];
  /** Keys of the snapshot that may repeat a secret: kept only where AWS still answers the same. */
  mayRepeat: readonly string[];
  /** The same, once the deploy itself used a secret. */
  mayRepeatIfSecret?: readonly string[];
}

export interface JournalVerdicts {
  fsxRoutes?: Map<string, FsxRouteHistory>;
  found: Map<string, JournaledBaseline>;
  /** Ids the journal decided, `found` or not: no other source may answer for them. */
  settled: ReadonlySet<string>;
  later: ReadonlyMap<string, readonly Record<string, unknown>[]>;
  /** Ids of `found` a killed deploy can have updated since: the journal lacks what it sent. */
  overtaken: ReadonlySet<string>;
  /** Whether every segment could be read. If not, an id outside `settled` is undecided too. */
  complete: boolean;
}

/**
 * A deploy that did not finish saved the records it updated without a baseline: the earlier one is
 * only in its journal. A fresh read cannot stand in for it, as it holds what changed outside cdkd.
 */
export function journaledBaselines(
  state: Pick<StackState, 'resources' | 'supersededJournalSegments'> &
    Partial<Pick<StackState, 'lastModified'>>,
  segments: readonly RollbackJournalSegment[] | null | undefined
): JournalVerdicts {
  const found = new Map<string, JournaledBaseline>();
  const settled = new Set<string>();
  const laterOf = new Map<string, Record<string, unknown>[]>();
  const overtaken = new Set<string>();
  const newest = new Map<string, { sent: Record<string, unknown> | undefined; at: number }>();
  const verdicts: Omit<JournalVerdicts, 'complete'> = { found, settled, later: laterOf, overtaken };
  const historyOf = (id: string, physicalId: string | undefined): FsxRouteHistory | undefined => {
    const current = Object.hasOwn(state.resources, id) ? state.resources[id] : undefined;
    if (
      !current ||
      current.resourceType !== 'AWS::FSx::FileSystem' ||
      current.provisionedBy !== 'sdk' ||
      current.physicalId !== physicalId ||
      current.observedProperties ||
      current.observedBaselineRefused ||
      current.awsReadRecordedKeys
    )
      return undefined;
    const history = (verdicts.fsxRoutes ??= new Map());
    if (!history.has(id)) history.set(id, new FsxRouteHistory(current.physicalId));
    return history.get(id);
  };
  // `undefined`: there is no journal. `null`: it could not be read.
  if (!Array.isArray(segments)) return { ...verdicts, complete: segments === undefined };
  const stamp = supersededJournalSegmentsOf(state);
  let complete = true;
  const noteLater = (logicalId: string, bag: Record<string, unknown> | undefined): void => {
    if (bag !== undefined) laterOf.set(logicalId, [...(laterOf.get(logicalId) ?? []), bag]);
  };
  for (const segment of [...(segments as readonly RollbackJournalSegment[])].reverse()) {
    if (isSegmentSupersededBySuccess(stamp, segment)) continue;
    if (!Array.isArray(segment.operations)) {
      complete = false;
      continue;
    }
    const failedOps = Array.isArray(segment.failedOperations) ? segment.failedOperations : [];
    if (segment.failedOperations !== undefined && failedOps !== segment.failedOperations) {
      complete = false;
    }
    // A failed replacement journals both; settling its create can drop the marks below.
    const failedAs = (changeType: 'CREATE' | 'UPDATE'): Set<string> =>
      new Set(failedOps.filter((op) => op.changeType === changeType).map((op) => op.logicalId));
    const [created, updated] = [failedAs('CREATE'), failedAs('UPDATE')];
    for (const op of failedOps) {
      const oldDeleted =
        op.oldDeletedBeforeCreate === true ||
        op.replacedResourceDeleted === true ||
        op.pendingReplacementOf?.deleted === true ||
        op.replacementOrphaned === 'delete-first';
      // The old resource is still there and unchanged: the bag went to the copy beside it.
      const besideOld =
        (created.has(op.logicalId) && updated.has(op.logicalId)) ||
        op.replacedPhysicalId !== undefined ||
        op.pendingReplacementOf !== undefined ||
        op.replacementOrphaned === 'create-first';
      if (oldDeleted || (op.changeType !== 'UPDATE' && !besideOld)) {
        settled.add(op.logicalId);
      } else if (!besideOld && !settled.has(op.logicalId)) {
        if (op.resourceType === 'AWS::FSx::FileSystem' && op.acceptedWrite === true) {
          historyOf(op.logicalId, op.physicalId)?.note(
            op.attemptedProperties,
            segment.timestamp,
            'attempt'
          );
        }
        noteLater(op.logicalId, op.attemptedProperties);
      }
    }
    const { replay, imported, displaced } = splitImportedOps(segment.operations, segment);
    for (const op of [...imported, ...displaced]) settled.add(op.logicalId);
    for (const op of replay.reverse()) {
      const { logicalId, previousState: before } = op;
      if (settled.has(logicalId) || !Object.hasOwn(state.resources, logicalId)) continue;
      const record = state.resources[logicalId]!;
      if (
        op.resourceType === 'AWS::FSx::FileSystem' &&
        op.changeType === 'UPDATE' &&
        before?.physicalId === record.physicalId &&
        before.resourceType === record.resourceType &&
        before.provisionedBy === 'sdk' &&
        !op.wasReplaced &&
        !op.oldDeletedBeforeCreate &&
        !before.observedBaselineRefused
      ) {
        const routes = historyOf(logicalId, op.physicalId);
        routes?.note(op.properties, segment.timestamp, 'declaration');
        routes?.before(before);
      }
      if (!newest.has(logicalId)) {
        newest.set(logicalId, { sent: op.properties, at: segment.timestamp });
      }
      if (
        op.changeType !== 'UPDATE' ||
        op.wasReplaced === true ||
        op.oldDeletedBeforeCreate === true ||
        before === undefined ||
        record.observedProperties !== undefined ||
        record.observedBaselineRefused === true ||
        before.observedBaselineRefused === true ||
        before.physicalId !== record.physicalId ||
        before.resourceType !== record.resourceType
      ) {
        settled.add(logicalId);
      } else if (before.observedProperties !== undefined) {
        settled.add(logicalId);
        noteLater(logicalId, op.properties);
        const { sent, at } = newest.get(logicalId)!;
        if (
          !deepEqualJsonValue(record.properties, sent) ||
          segment.timestamp !== at ||
          (state.lastModified ?? 0) > at + SAME_DEPLOY_SAVES_WITHIN_MS
        ) {
          overtaken.add(logicalId);
        }
        const later = [record.properties ?? {}, ...(laterOf.get(logicalId) ?? [])];
        found.set(logicalId, {
          record: before,
          later,
          mayRepeat: mayRepeatFromJournal(before, record, later),
        });
      } else {
        noteLater(logicalId, op.properties);
        noteLater(logicalId, before.properties ?? {});
      }
    }
  }
  return { ...verdicts, complete };
}
