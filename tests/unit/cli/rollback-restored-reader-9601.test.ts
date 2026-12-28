/**
 * go-to-k/cdkd#9601: a record a newer segment's rollback put back whole reads nothing that deploy
 * left, so it refuses no older segment. Over every order of writes and outcomes, the ids the
 * journal carries as unproven are the ones really left.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { carrySupersededIds, addSupersededIds } from '../../../src/state/s3-state-backend/shared.js';
import { dropVoidProofs, newerIdsLeftBy, newerIdsOf, NOTHING_NEWER, restoredFingerprint } from '../../../src/state/newer-ids.js';
import { newerJournalIds } from '../../../src/deployment/nested-child-journal.js';
import { restoredByReplay } from '../../../src/deployment/rollback-executor/restored-records.js';
import { parseRollbackJournal, type RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::SNS::Subscription';
const rec = (value: string, over: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 't-1',
  resourceType: TYPE,
  properties: { TopicArn: value },
  attributes: {},
  dependencies: ['A'],
  ...over,
});
const segment = (over: Partial<RollbackJournalSegment>): RollbackJournalSegment => ({
  timestamp: 1,
  reason: 'no-rollback-failure',
  initialDeploy: false,
  operations: [],
  ...over,
});
const update = (id: string, previousState?: ResourceState) =>
  ({
    logicalId: id,
    changeType: previousState === undefined ? 'CREATE' : 'UPDATE',
    resourceType: TYPE,
    physicalId: 't-1',
    ...(previousState && { previousState }),
  }) as RollbackJournalSegment['operations'][number];

const NOW = { T: rec('now') };
const proof = (record: ResourceState = NOW.T): Record<string, string> => ({
  T: restoredFingerprint(record)!,
});
const left = (on: RollbackJournalSegment, records: Record<string, ResourceState> = NOW): string[] => [
  ...newerIdsOf(on, NOTHING_NEWER, records),
];

describe('restoredByReplay', () => {
  const before = rec('before');
  const seg = segment({ operations: [update('T', before)] });
  const put = (record?: ResourceState, on = seg): string[] =>
    Object.keys(restoredByReplay(on, record === undefined ? {} : { T: record }));

  it('names a record that is again what it was before the deploy', () => {
    expect(put(rec('before'))).toEqual(['T']);
  });

  it.each<[string, ResourceState | undefined]>([
    ['left on its new value', rec('after')],
    ['pointed at another copy', rec('copy')],
    ['on another copy', rec('before', { physicalId: 't-2' })],
    ['with other dependencies', rec('before', { dependencies: ['A', 'B'] })],
    ['with a property still unsettled', rec('before', { unsettledProperties: ['TopicArn'] })],
    ['of another type', rec('before', { resourceType: 'AWS::SQS::Queue' })],
    ['gone from state', undefined],
  ])('does not name one %s', (_label, record) => {
    expect(put(record)).toEqual([]);
  });

  it('does not name a created record, a masked one, or one whose update also failed', () => {
    expect(put(rec('before'), segment({ operations: [update('T')] }))).toEqual([]);
    expect(put(rec('***'), segment({ operations: [update('T', rec('***'))] }))).toEqual([]);
    const read = '{{resolve:secretsmanager:s:SecretString:p}}';
    expect(put(rec(read), segment({ operations: [update('T', rec(read))] }))).toEqual([]);
    const failed = { ...seg, failedOperations: [update('T', before)] } as RollbackJournalSegment;
    expect(put(rec('before'), failed)).toEqual([]);
  });

  it('does not name a replaced one: re-created, left on the new copy, or under the same id', () => {
    const replacedBy = (over: object): RollbackJournalSegment =>
      segment({ operations: [{ ...update('T', before), ...over }] });
    const replaced = replacedBy({ physicalId: 't-new', wasReplaced: true });
    for (const id of ['t-new', 't-2', 't-1']) {
      expect(put(rec('before', { physicalId: id }), replaced)).toEqual([]);
    }
    expect(put(rec('before'), replacedBy({ physicalId: 't-1', wasReplaced: true }))).toEqual([]);
    expect(put(rec('before'), replacedBy({ physicalId: 't-1', oldDeletedBeforeCreate: true }))).toEqual([]);
  });

  it('digests the record as state saves it', () => {
    const clear = { T: rec('before') };
    expect(restoredByReplay(seg, clear, { T: rec('***') })).toEqual({});
    expect(restoredByReplay(seg, clear, {})).toEqual({});
  });
});

/**
 * Up to three segments newer than the oldest. Each has an op on T or none, or a failed one, and its
 * rollback puts T back or leaves it. T is left for the oldest when the oldest op on T was not
 * undone, or a failed one is newer than the undoing.
 */
const outcomes = ['none', 'restored', 'left', 'failed'] as const;
type Outcome = (typeof outcomes)[number];
const runs = [1, 2, 3].flatMap((n) => {
  let all: Outcome[][] = [[]];
  for (let i = 0; i < n; i++) all = all.flatMap((r) => outcomes.map((o) => [...r, o]));
  return all;
});
const segmentOf = (o: Outcome): RollbackJournalSegment =>
  segment({
    operations: o === 'restored' || o === 'left' ? [update('T', NOW.T)] : [],
    ...(o === 'failed' && {
      failedOperations: [update('T', NOW.T)] as RollbackJournalSegment['failedOperations'],
    }),
  });
const leftFor = (run: readonly Outcome[]): string[] => {
  const written = run.filter((o) => o !== 'none');
  const oldestOp = written.findIndex((o) => o !== 'failed');
  if (oldestOp < 0) return [];
  return written[oldestOp] === 'left' || written.slice(oldestOp).includes('failed') ? ['T'] : [];
};

describe('the ids left for the oldest segment', () => {
  it.each(runs.map((run) => [run.join(','), run] as const))('replayed in one run: %s', (_name, run) => {
    const segments = [segment({}), ...run.map(segmentOf)];
    const replayed = new Map(
      run.map((o, i) => [segments[i + 1]!, o === 'restored' ? proof() : {}] as const)
    );
    expect([
      ...newerJournalIds(segments, segments[0]!, NOW, (newer) => replayed.get(newer)),
    ]).toEqual(leftFor(run));
  });

  it.each(runs.map((run) => [run.join(','), run] as const))(
    'popped one by one, never fewer than are left: %s',
    (_name, run) => {
      const segments = [segment({}), ...run.map(segmentOf)];
      for (let s = run.length; s > 0; s--) {
        carrySupersededIds(segments[s]!, segments[s - 1], run[s - 1] === 'restored' ? proof() : {});
      }
      // A failed update leaves no id behind once its segment is popped; its marks are on the record.
      const marked = { T: rec('now', { unsettledProperties: ['TopicArn'] }) };
      const now = left(segments[0]!, run.includes('failed') ? marked : NOW);
      expect(now).toEqual(expect.arrayContaining(leftFor(run)));
      if (!run.includes('failed')) expect(now).toEqual(leftFor(run));
    }
  );

  it.each(runs.map((run) => [run.join(','), run] as const))('saved, then dropped: %s', (_name, run) => {
    const segments = [
      segment({}),
      ...run.map((o) => ({
        ...segmentOf(o),
        leftCopies: {},
        ...(o === 'restored' && { ownRestoredRecords: proof() }),
      })),
    ];
    expect([...newerJournalIds(segments, segments[0]!, NOW)]).toEqual(leftFor(run));
    if (run.includes('failed')) return;
    for (let s = run.length; s > 0; s--) carrySupersededIds(segments[s]!, segments[s - 1]);
    expect(left(segments[0]!)).toEqual(leftFor(run));
  });

  it.each([
    ['put back in this run', segment({ operations: [update('T', NOW.T)] }), proof()],
    ['put back in an earlier one', segment({ supersededLogicalIds: ['T'], restoredRecords: proof() }), {}],
  ])('one %s counts again once the rollback of a segment in between writes it', (_label, newest, restored) => {
    const middle = segment({ operations: [update('B', rec('b'))] });
    const records = { T: rec('now'), B: rec('b') };
    const first = newerIdsLeftBy(newest, newerIdsOf(newest, NOTHING_NEWER, records), NOTHING_NEWER, restored);
    const second = newerIdsLeftBy(middle, newerIdsOf(middle, first, records), first, {
      B: restoredFingerprint(records.B)!,
    });
    expect([...newerIdsOf(segment({}), second, records)]).toEqual([]);
    // It points T at a copy it re-created.
    expect([...newerIdsOf(segment({}), second, { ...records, T: rec('copy') })]).toEqual(['T']);
  });

  it('what an earlier attempt left there stays, whatever a newer one restores', () => {
    const older = segment({ supersededLogicalIds: ['T'] });
    carrySupersededIds(segment({ operations: [update('T')] }), older, proof());
    expect(left(older)).toEqual(['T']);
  });
});

describe('a saved proof counts only while the record is the one put back', () => {
  const proven = segment({ supersededLogicalIds: ['T'], restoredRecords: proof() });

  it('holds for that record, whatever it does not name', () => {
    expect(left(proven)).toEqual([]);
    expect(left(proven, { T: rec('now', { attributes: { Seen: 1 } }) })).toEqual([]);
  });

  it.each<[string, Record<string, ResourceState>]>([
    ['an import or an older cdkd wrote another value', { T: rec('later') }],
    ['it is on another copy', { T: rec('now', { physicalId: 't-9' }) }],
    ['it reads something more', { T: rec('now', { dependencies: ['A', 'B'] }) }],
    ['a failed update left a property unsettled', { T: rec('now', { unsettledProperties: ['X'] }) }],
    ['it is gone', {}],
  ])('is void once %s', (_label, records) => {
    expect(left(proven, records)).toEqual(['T']);
    const nested = segment({ operations: [update('T')], ownRestoredRecords: proof() });
    const older = segment({});
    expect([...newerJournalIds([older, nested], older, records)]).toEqual(['T']);
  });

  it('is void while a newer update of it failed', () => {
    const newer = { ids: new Set<string>(), failed: new Set(['T']), restored: {} };
    expect([...newerIdsOf(proven, newer, NOW)]).toEqual(['T']);
    const older = structuredClone(proven);
    carrySupersededIds(segmentOf('failed'), older);
    expect(left(older)).toEqual(['T']);
  });

  it('stays void when a newer rollback puts back what voided it', () => {
    const written = rec('later');
    const older = structuredClone(proven);
    const deploy = segment({ operations: [update('T', written)] });
    carrySupersededIds(deploy, older, proof(written));
    expect(left(older, { T: written })).toEqual(['T']);
    // By way of a segment that has no op on it.
    const between = segment({ supersededLogicalIds: ['T'], restoredRecords: proof(written) });
    const oldest = structuredClone(proven);
    carrySupersededIds(between, oldest);
    expect(left(oldest, { T: written })).toEqual(['T']);
  });

  it('is dropped once a new segment wrote the id and did not find it as proven', () => {
    const append = (previous: ResourceState | undefined, field: 'operations' | 'failedOperations') => {
      const older = structuredClone(proven);
      dropVoidProofs([older], segment({ [field]: [update('T', previous)] }), () => ({ T: rec('new') }));
      return older.restoredRecords;
    };
    for (const field of ['operations', 'failedOperations'] as const) {
      expect(append(NOW.T, field)).toEqual(proof());
      expect(append(rec('later'), field)).toBeUndefined();
      // The value is masked by now.
      expect(append(rec('***'), field)).toBeUndefined();
      expect(append(undefined, field)).toBeUndefined();
    }
  });

  it('is dropped once state holds the record of an id no op wrote differently', () => {
    for (const field of ['restoredRecords', 'ownRestoredRecords'] as const) {
      const append = (saved?: () => Record<string, ResourceState>) => {
        const older = segment({ [field]: proof() });
        dropVoidProofs([older], segment({ operations: [update('Other', rec('x'))] }), saved);
        return older[field];
      };
      expect(append(() => ({ T: NOW.T }))).toEqual(proof());
      // The value is a parameter with NoEcho now: masked in state, and no change to deploy.
      expect(append(() => ({ T: rec('***') }))).toBeUndefined();
      expect(append(() => ({}))).toBeUndefined();
      expect(append()).toBeUndefined();
    }
  });

  it('asks for the saved records only where an older segment has a proof', () => {
    const saved = vi.fn(() => ({}));
    dropVoidProofs([segment({})], segment({ operations: [update('T', NOW.T)] }), saved);
    expect(saved).not.toHaveBeenCalled();
  });

  it('is dropped when an import marks the id', () => {
    const older = segment({ supersededLogicalIds: ['T', 'U'], restoredRecords: { ...proof(), U: 'u' } });
    addSupersededIds(older, ['T']);
    expect(older.restoredRecords).toEqual({ U: 'u' });
    addSupersededIds(older, ['U']);
    expect(older).not.toHaveProperty('restoredRecords');
  });

  it('a malformed one refuses the journal', () => {
    const journal = (over: object): string =>
      JSON.stringify({ journalVersion: 1, stackName: 'S', region: 'r', segments: [{ ...segment({}), ...over }] });
    expect(() => parseRollbackJournal(journal({ restoredRecords: { T: 'x' } }), 'S')).not.toThrow();
    for (const field of ['restoredRecords', 'ownRestoredRecords']) {
      for (const bad of [['T'], 'T', null, { T: 1 }]) {
        expect(() => parseRollbackJournal(journal({ [field]: bad }), 'S')).toThrow(field);
      }
    }
  });
});
