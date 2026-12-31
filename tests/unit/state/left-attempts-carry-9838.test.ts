/**
 * go-to-k/cdkd#9838: the newer failed updates a rollback leaves as AWS holds them go onto the older
 * segment in the same PUT that removes theirs, by every route that removes one.
 */
import { mergeLeftAttempts } from '../../../src/types/rollback-journal-left-attempts.js';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  addRollbackJournalEvidence,
  dropRollbackJournalSegments,
  popRollbackJournalSegment,
  markRollbackJournalSuperseded,
  reduceRollbackJournalToFailedOperations,
} from '../../../src/state/s3-state-backend/rollback-journal.js';
import { stripFailedOpsJournal } from '../../../src/cli/commands/rollback/deferred-readers.js';
import { dropHandledChildFailedOps } from '../../../src/deployment/nested-child-failed-ops.js';
import { carrySupersededIds } from '../../../src/state/s3-state-backend/shared.js';
import {
  leftAttemptOf,
  mayHoldAttemptOnRecord,
} from '../../../src/deployment/rollback-executor/left-attempts.js';
import {
  leftByReplay,
  unprovenMarker,
} from '../../../src/deployment/rollback-executor/segment-attempt-guard.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction/pairs.js';
import {
  parseRollbackJournal,
  ROLLBACK_JOURNAL_VERSION,
  type RollbackJournalSegment,
} from '../../../src/types/rollback-journal.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { LeftAttempt } from '../../../src/types/rollback-journal-left-attempts.js';

const TYPE = 'AWS::SQS::Queue';
const failed = (over: Partial<FailedOperation> = {}): FailedOperation =>
  ({
    logicalId: 'Q',
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: 'q-1',
    provisionedBy: 'sdk',
    previousState: {
      physicalId: 'q-1',
      resourceType: TYPE,
      properties: { V: 'old', K: 'k', S: 'same' },
      attributes: {},
      dependencies: [],
    },
    attemptedProperties: { V: 'new', K: 'k', S: 'same' },
    reads: ['R'],
    ...over,
  }) as FailedOperation;
const ENTRY: LeftAttempt = {
  logicalId: 'Q',
  physicalId: 'q-1',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  keys: ['V'],
  reads: ['R'],
  sent: [{ V: 'new' }],
};

const segment = (timestamp: number, extra: Partial<RollbackJournalSegment> = {}) => ({
  timestamp,
  runId: `run-${timestamp}`,
  reason: 'no-rollback-failure' as const,
  initialDeploy: false,
  operations: [],
  ...extra,
});

function store(segments: object[]) {
  const box = {
    body: JSON.stringify({ journalVersion: ROLLBACK_JOURNAL_VERSION, stackName: 'S', region: 'us-east-1', segments }),
  };
  const backend = {
    loadRollbackJournal: async () => (box.body === '' ? undefined : parseRollbackJournal(box.body, 'S')),
    putRawObject: async (_key: string, text: string) => {
      box.body = text;
    },
    deleteRollbackJournal: async () => {
      box.body = '';
    },
    getRollbackJournalKey: () => 'k',
  };
  return { segments: () => parseRollbackJournal(box.body, 'S').segments, backend: backend as never };
}

describe('which failed ops leave an attempt', () => {
  it('an update that applied in place, with the keys it may have sent', () => {
    expect(leftAttemptOf(failed(), [])).toEqual(ENTRY);
  });

  it('carries what it sent as the journal spells it: a masked value stays masked', () => {
    const entry = leftAttemptOf(failed({ attemptedProperties: { V: '***', K: 'k', S: 'same' } }), []);
    expect(entry?.sent).toEqual([{ V: '***' }]);
  });

  it('reads an older journal entry, which names no values, as names only', () => {
    const { sent: _sent, ...older } = ENTRY;
    const parsed = parseRollbackJournal(
      JSON.stringify({
        journalVersion: ROLLBACK_JOURNAL_VERSION,
        stackName: 'S',
        region: 'us-east-1',
        segments: [segment(1, { leftAttempts: [older] })],
      }),
      'S'
    );
    expect(parsed.segments[0]!.leftAttempts).toEqual([older]);
  });

  it('a merge with an entry that names no values knows none', () => {
    const { sent: _sent, ...older } = ENTRY;
    expect(mergeLeftAttempts([ENTRY], [older])[0]).not.toHaveProperty('sent');
    expect(mergeLeftAttempts([ENTRY], [{ ...ENTRY, sent: [] }])[0]).not.toHaveProperty('sent');
    expect(mergeLeftAttempts([ENTRY], [{ ...ENTRY, sent: [{ V: 'newer' }] }])[0]!.sent).toEqual([{ V: 'new' }, { V: 'newer' }]);
  });

  it('refuses an entry whose values are not one bag per attempt', () => {
    const body = (sent: unknown) =>
      JSON.stringify({
        journalVersion: ROLLBACK_JOURNAL_VERSION,
        stackName: 'S',
        region: 'us-east-1',
        segments: [segment(1, { leftAttempts: [{ ...ENTRY, sent: sent as never }] })],
      });
    expect(() => parseRollbackJournal(body([{ V: 'new' }]), 'S')).not.toThrow();
    expect(() => parseRollbackJournal(body({ V: 'new' }), 'S')).toThrow();
    expect(() => parseRollbackJournal(body(['new']), 'S')).toThrow();
  });

  it.each<[string, Partial<FailedOperation>]>([
    ['a create', { changeType: 'CREATE' }],
    ['one that applied nothing', { attemptedProperties: undefined }],
    ['a replacement attempt', { replacementAttempt: 'old-untouched' } as Partial<FailedOperation>],
    ['an orphaned replacement', { replacementOrphaned: 'delete-first' } as Partial<FailedOperation>],
    ['a delete-first replacement', { oldDeletedBeforeCreate: true }],
  ])('not %s', (_what, over) => {
    const op = failed(over);
    expect(mayHoldAttemptOnRecord(op, [op])).toBe(false);
  });

  it('not an update whose replacement never swapped', () => {
    const op = failed();
    const orphan = { ...failed({ changeType: 'CREATE', physicalId: 'q-2' }), replacedPhysicalId: 'q-1' } as FailedOperation;
    expect(mayHoldAttemptOnRecord(op, [op, orphan])).toBe(false);
  });

  it('keys: what it sent as changed, differs in, or masks', () => {
    const op = failed({
      attemptedProperties: { V: 'new', K: 'k', S: SECRET_MASK },
      previousState: { ...failed().previousState!, properties: { V: 'old', K: 'k', S: SECRET_MASK } },
      sentAsChanged: ['K'],
    } as Partial<FailedOperation>);
    expect(leftAttemptOf(op, [op])?.keys).toEqual(['K', 'S', 'V']);
  });

  it('unknown keys when what it replaced is unknown, and every key either side names when none differs', () => {
    expect(leftAttemptOf(failed({ previousState: undefined, physicalId: 'q-1' }), [])?.keys).toBe('*');
    expect(leftAttemptOf(failed({ attemptedProperties: { V: 'old', K: 'k', S: 'same' } }), [])?.keys).toEqual(['K', 'S', 'V']);
  });

  it('reads anything when what it read is malformed', () => {
    expect(leftAttemptOf(failed({ reads: [7] as never }), [])?.reads).toBe('*');
  });
});

describe('carrying left attempts', () => {
  it('carrySupersededIds puts the removed segment’s, and its left ops’, onto the older one', () => {
    const older = segment(1, { leftAttempts: [{ ...ENTRY, logicalId: 'O', physicalId: 'o-1' }] });
    const removed = {
      ...segment(2, { leftAttempts: [{ ...ENTRY, keys: ['K'] }] }),
      failedOperations: [failed()],
    };
    carrySupersededIds(removed as RollbackJournalSegment, older as RollbackJournalSegment);
    expect(older.leftAttempts).toEqual([
      { ...ENTRY, logicalId: 'O', physicalId: 'o-1' },
      { ...ENTRY, keys: ['K', 'V'] },
    ]);
  });

  it('a pop carries the failed ops the rollback left in the same PUT', async () => {
    const { backend, segments } = store([segment(1), segment(2, { failedOperations: [failed()] })]);
    await popRollbackJournalSegment.call(backend, 'S', 'us-east-1');
    expect(segments()).toHaveLength(1);
    expect(segments()[0]!.leftAttempts).toEqual([ENTRY]);
  });

  it('a deploy that wrote a resource drops its entries: its record is current again', async () => {
    const other = { ...ENTRY, logicalId: 'O', physicalId: 'o-1' };
    const { backend, segments } = store([segment(1, { leftAttempts: [ENTRY, other] }), segment(2)]);
    await markRollbackJournalSuperseded.call(backend, 'S', 'us-east-1', ['Q']);
    expect(segments()[0]!.leftAttempts).toEqual([other]);
    const kept = failed({ logicalId: 'K', physicalId: 'k-1', previousState: { ...failed().previousState!, physicalId: 'k-1' } });
    const reduced = store([segment(1, { failedOperations: [kept], leftAttempts: [ENTRY, other] })]);
    await reduceRollbackJournalToFailedOperations.call(reduced.backend, 'S', 'us-east-1', (op: FailedOperation) => op.logicalId === 'K', ['O']);
    expect(reduced.segments()[0]!.leftAttempts).toEqual([ENTRY]);
    // A nested child's deploy writes ids it supersedes none of.
    const child = store([segment(1, { failedOperations: [kept], leftAttempts: [ENTRY, other] })]);
    await reduceRollbackJournalToFailedOperations.call(child.backend, 'S', 'us-east-1', (op: FailedOperation) => op.logicalId === 'K', [], () => false, ['Q']);
    expect(child.segments()[0]!.leftAttempts).toEqual([other]);
  });

  it('a revert sent that did not land whole is saved on the segment below before the strip drops it', async () => {
    const below = segment(1);
    const above = { ...segment(2), failedOperations: [failed()] };
    const saved: unknown[] = [];
    const backend = { addRollbackJournalEvidence: async (...a: unknown[]) => void saved.push(a) };
    const mark = unprovenMarker(backend, { journal: { segments: [below, above] as never }, stackName: 'S', region: 'us-east-1' }, above as never);
    const order: string[] = [];
    const op = above.failedOperations[0]!;
    await stripFailedOpsJournal(
      {
        segment: above,
        writable: () => true,
        markLeft: async (ops) => (order.push('mark'), mark(ops)),
        set: async (ops) => void order.push(`set:${ops.length}`),
        logger: { warn: () => {} },
        stackName: 'S',
        region: 'us-east-1',
      },
      [],
      [op]
    );
    expect(order).toEqual(['mark', 'set:0']);
    expect((below as { leftAttempts?: unknown }).leftAttempts).toEqual([ENTRY]);
    expect(saved).toHaveLength(1);
  });

  it('a revert not landed whole on the oldest segment has nowhere to go, so it stays journaled', async () => {
    const only = { ...segment(1), failedOperations: [failed()] };
    const backend = { addRollbackJournalEvidence: vi.fn(async () => true) };
    const mark = unprovenMarker(backend, { journal: { segments: [only] as never }, stackName: 'S', region: 'us-east-1' }, only as never);
    await expect(mark(only.failedOperations)).resolves.toBe(false);
    expect(backend.addRollbackJournalEvidence).not.toHaveBeenCalled();
  });

  it('a revert not landed whole whose mark cannot be saved stays journaled', async () => {
    const op = failed();
    const sets: number[] = [];
    await stripFailedOpsJournal(
      {
        segment: { failedOperations: [op] },
        writable: () => true,
        markLeft: async () => false,
        set: async (ops) => void sets.push(ops.length),
        logger: { warn: () => {} },
        stackName: 'S',
        region: 'us-east-1',
      },
      [],
      [op]
    );
    expect(sets).toEqual([]);
  });

  it.each([
    [true, 1],
    [false, 0],
  ])('a nested child drops a revert not landed whole only once its mark is saved (%s)', async (saved, drops) => {
    const op = failed();
    const seg = { ...segment(2), failedOperations: [op] } as RollbackJournalSegment;
    let dropped = 0;
    const marked: unknown[] = [];
    await dropHandledChildFailedOps({
      stateBackend: {
        dropRollbackJournalFailedOperations: async () => (dropped++, 1),
        rewriteRollbackJournalFailedOperations: async () => 0,
      } as never,
      childStackName: 'P~C',
      region: 'us-east-1',
      segment: { ...seg, operations: [] },
      ops: [op],
      result: { remainingFailedOps: [], unprovenReverts: [op] } as never,
      entries: new Map([[op, [JSON.stringify(op)]]]),
      logger: { warn: () => {} },
      markLeft: async (ops) => (marked.push(ops), saved),
    });
    expect(marked).toEqual([[op]]);
    expect(dropped).toBe(drops);
  });

  it('a pop of a segment with nothing left carries nothing', async () => {
    const { backend, segments } = store([segment(1), segment(2)]);
    await popRollbackJournalSegment.call(backend, 'S', 'us-east-1');
    expect(segments()[0]).not.toHaveProperty('leftAttempts');
  });

  it('a drop carries onto the segment below it', async () => {
    const { backend, segments } = store([segment(1), segment(2, { failedOperations: [failed()] })]);
    await dropRollbackJournalSegments.call(backend, 'S', 'us-east-1', (s: RollbackJournalSegment) => s.timestamp === 2);
    expect(segments()[0]!.leftAttempts).toEqual([ENTRY]);
  });

  it('a reduce carries what it drops onto the older segments it keeps', async () => {
    const kept = failed({ logicalId: 'K', physicalId: 'k-1', previousState: { ...failed().previousState!, physicalId: 'k-1' } });
    const { backend, segments } = store([
      segment(1, { failedOperations: [kept] }),
      segment(2, { failedOperations: [failed()] }),
    ]);
    await reduceRollbackJournalToFailedOperations.call(backend, 'S', 'us-east-1', (op: FailedOperation) => op.logicalId === 'K');
    const left = segments();
    expect(left.map((s) => s.timestamp)).toEqual([1]);
    expect(left[0]!.leftAttempts).toEqual([ENTRY]);
  });

  it('evidence replaces the segment’s list, and an empty one removes it', async () => {
    const { backend, segments } = store([segment(1, { leftAttempts: [ENTRY] }), segment(2)]);
    const other = { ...ENTRY, logicalId: 'O', physicalId: 'o-1' };
    await addRollbackJournalEvidence.call(backend, 'S', 'us-east-1', { leftAttempts: [other] }, { timestamp: 1, runId: 'run-1' });
    expect(segments()[0]!.leftAttempts).toEqual([other]);
    await addRollbackJournalEvidence.call(backend, 'S', 'us-east-1', { leftAttempts: [] }, { timestamp: 1, runId: 'run-1' });
    expect(segments()[0]).not.toHaveProperty('leftAttempts');
  });

  it('a nested child leaves what its guard kept and what it did not send or revert', () => {
    const sent = failed({ logicalId: 'A', physicalId: 'a-1' });
    const unsent = failed({ logicalId: 'B', physicalId: 'b-1' });
    const unreverted = failed({ logicalId: 'C', physicalId: 'c-1' });
    const shown = leftByReplay(
      undefined,
      [ENTRY],
      [sent, unsent, unreverted],
      new Set([sent, unreverted]),
      new Set([unreverted])
    ).map((e) => e.logicalId);
    expect(shown.sort()).toEqual(['B', 'C', 'Q']);
  });
});
