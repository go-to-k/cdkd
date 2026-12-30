/**
 * go-to-k/cdkd#9838: the failed ops a rollback leaves as AWS holds them are newer records to the
 * older segments, with what each one's template read. Exactly those: a failed op the run sent is
 * not, nor one an automatic rollback's pop names nothing of.
 */
import { describe, it, expect } from 'vite-plus/test';
import { carrySupersededIds } from '../../../src/state/s3-state-backend/shared.js';
import {
  failedNewerOf,
  newerIdsLeftBy,
  newerIdsOf,
  NOTHING_NEWER,
} from '../../../src/state/newer-ids.js';
import { popRollbackJournalSegment } from '../../../src/state/s3-state-backend/rollback-journal.js';
import { newerJournalFailed, newerJournalIds } from '../../../src/deployment/nested-child-journal.js';
import {
  withFailedNewerReads,
  type RollbackJournal,
  type RollbackJournalSegment,
} from '../../../src/types/rollback-journal.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::SQS::Queue';
const rec = (deps: string[] = []): ResourceState => ({
  physicalId: 'q',
  resourceType: TYPE,
  properties: {},
  attributes: {},
  dependencies: deps,
});
const failed = (id: string, reads?: string[]): FailedOperation =>
  ({
    logicalId: id,
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: 'q',
    previousState: rec(),
    ...(reads && { reads }),
  }) as FailedOperation;
const segment = (over: Partial<RollbackJournalSegment>, ts = 1): RollbackJournalSegment => ({
  timestamp: ts,
  runId: `run-${ts}`,
  reason: 'no-rollback-failure',
  initialDeploy: false,
  operations: [],
  ...over,
});
const RECORDS = { A: rec(), B: rec(['A']), C: rec() };

describe('withFailedNewerReads', () => {
  it('unions reads per id and sorts them; unknown reads add the id with none', () => {
    expect(
      withFailedNewerReads({ B: ['C'] }, [failed('B', ['A']), failed('B', ['C']), failed('D')])
    ).toEqual({ B: ['A', 'C'], D: [] });
  });
});

describe('newerIdsLeftBy: the explicit list', () => {
  const seg = segment({ failedOperations: [failed('B', ['A', 'C']), failed('C')] });

  it('names only the failed ops the run left, with their reads', () => {
    const left = newerIdsLeftBy(seg, new Set(), NOTHING_NEWER, {}, { B: ['A', 'C'] });
    expect([...left.ids]).toEqual(['B']);
    expect(left.failedLeft).toEqual({ B: ['A', 'C'] });
    const older = segment({});
    expect([...newerIdsOf(older, left, RECORDS)]).toEqual(['B']);
    expect([...failedNewerOf(older, left)]).toEqual([['B', ['A', 'C']]]);
  });

  it('names none when the run sent every failed op (--revert-failed)', () => {
    const left = newerIdsLeftBy(seg, new Set(), NOTHING_NEWER, {}, {});
    expect([...left.ids]).toEqual([]);
    expect(left.failedLeft).toEqual({});
  });

  it('defaults to every failed op, as a drop that replays none', () => {
    const left = newerIdsLeftBy(seg, new Set(), NOTHING_NEWER, {});
    expect(left.failedLeft).toEqual({ B: ['A', 'C'], C: [] });
  });

  it('carries what an even newer segment left, and what the segment itself holds on disk', () => {
    const first = newerIdsLeftBy(seg, new Set(), NOTHING_NEWER, {}, { C: [] });
    const between = segment({ failedNewerReads: { A: ['C'] } });
    const second = newerIdsLeftBy(between, newerIdsOf(between, first, RECORDS), first, {}, {});
    expect(second.failedLeft).toEqual({ A: ['C'], C: [] });
    expect([...second.ids].sort()).toEqual(['A', 'C']);
  });
});

describe('carrySupersededIds and the pop', () => {
  it('a drop carries every failed op of the removed segment', () => {
    const older = segment({});
    carrySupersededIds(segment({ failedOperations: [failed('B', ['A'])] }, 2), older);
    expect(older.failedNewerReads).toEqual({ B: ['A'] });
  });

  it('merges what the removed segment and the older one already hold', () => {
    const older = segment({ failedNewerReads: { C: [] } });
    carrySupersededIds(
      segment({ failedNewerReads: { B: ['C'] }, failedOperations: [failed('B', ['A'])] }, 2),
      older,
      {},
      {}
    );
    expect(older.failedNewerReads).toEqual({ B: ['C'], C: [] });
  });

  const popped = async (leftFailed?: Record<string, string[]>) => {
    const journal: RollbackJournal = {
      journalVersion: 1,
      stackName: 'S',
      region: 'r',
      segments: [
        segment({ operations: [] }, 1),
        segment({ failedOperations: [failed('B', ['A'])] }, 2),
      ],
    };
    const written: string[] = [];
    const store = {
      loadRollbackJournal: async () => structuredClone(journal),
      deleteRollbackJournal: async () => undefined,
      putRawObject: async (_key: string, body: string) => {
        written.push(body);
      },
      getRollbackJournalKey: () => 'k',
    };
    await popRollbackJournalSegment.call(
      store as never,
      'S',
      'r',
      undefined,
      [],
      undefined,
      {},
      [],
      leftFailed
    );
    return written.at(-1)!;
  };

  it('a pop carries the list it is given', async () => {
    expect(JSON.parse(await popped({ B: ['A'] })).segments[0].failedNewerReads).toEqual({
      B: ['A'],
    });
  });

  // An automatic rollback's settle names none: the ops it left go to a new segment of their own.
  it('a pop given no list writes the journal as before: no field, the same bytes', async () => {
    const body = await popped();
    expect(body).not.toContain('failedNewerReads');
    expect(body).toBe(
      JSON.stringify(
        {
          journalVersion: 1,
          stackName: 'S',
          region: 'r',
          segments: [segment({ operations: [] }, 1)],
        },
        null,
        2
      )
    );
  });
});

describe('newerJournalIds / newerJournalFailed: a nested child', () => {
  const older = segment({}, 1);
  const newer = segment({ failedOperations: [failed('B', ['A'])] }, 2);
  const all = [older, newer];

  it('takes what this run left of a newer segment it replayed', () => {
    const args = [all, older, RECORDS, () => undefined, () => ({})] as const;
    expect([...newerJournalIds(...args)]).toEqual([]);
    expect([...newerJournalFailed(...args)]).toEqual([]);
  });

  it('takes every failed op of a newer segment it did not replay', () => {
    const args = [all, older, RECORDS] as const;
    expect([...newerJournalIds(...args)]).toEqual(['B']);
    expect([...newerJournalFailed(...args)]).toEqual([['B', ['A']]]);
  });
});
