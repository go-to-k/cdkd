/**
 * go-to-k/cdkd#9741 (the token form of #9445's reused-copy-id cases): the journal keeps a
 * re-create link with its token through every pop, drop and carry, and a loaded link vouches only
 * for a record carrying that token. A newer op naming the copy id, a second source for it, or a
 * write whose outcome is unseen voids nothing: the record's token decides at use.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  carryEvidence,
  dropRollbackJournalSegments,
  loadRollbackJournal,
  popRollbackJournalSegment,
} from '../../../src/state/s3-state-backend/rollback-journal.js';
import { withoutPendingParentSegments } from '../../../src/cli/commands/rollback/superseded-segments.js';
import { NESTED_PENDING_PARENT_REASON } from '../../../src/deployment/nested-child-journal.js';
import { loadSegmentMoves, replayMovesOf, type RevisionMoves } from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { ProvenCopies, RollbackJournal, RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';

const rec = (physicalId: string, token?: string, id = physicalId): ResourceState =>
  ({
    physicalId,
    resourceType: 'AWS::SNS::Topic',
    properties: {},
    attributes: {},
    dependencies: [],
    ...(token !== undefined && { incarnation: { id, token } }),
  }) as ResourceState;

const seg = (
  timestamp: number,
  names: string[],
  provenCopies?: ProvenCopies,
  extra: Partial<RollbackJournalSegment> = {}
): RollbackJournalSegment =>
  ({
    timestamp,
    runId: `r${timestamp}`,
    reason: 'no-rollback-failure',
    initialDeploy: false,
    operations: names.map((id) => ({ logicalId: 'X', changeType: 'CREATE', resourceType: 'AWS::SNS::Topic', physicalId: id, properties: {} })),
    ...(provenCopies ? { provenCopies } : {}),
    ...extra,
  }) as RollbackJournalSegment;
const pending = { reason: NESTED_PENDING_PARENT_REASON } as Partial<RollbackJournalSegment>;

/** A journal on a fake bucket: every write is the whole JSON body, every read parses it. */
function store(segments: RollbackJournalSegment[]) {
  let body: string | null = JSON.stringify({ journalVersion: 1, stackName: 'S', region: 'us-east-1', segments });
  const s = {
    journalTouches: new Map(),
    journalsReadAbsent: new Set(),
    rollbackJournalKey: () => 'k',
    getRollbackJournalKey: () => 'k',
    readStackFile: async () => body,
    putRawObject: async (_key: string, next: string) => {
      body = next;
    },
    deleteRollbackJournal: async () => {
      body = null;
    },
    loadRollbackJournal: (): Promise<RollbackJournal | null> => loadRollbackJournal.call(s as never, 'S', 'us-east-1'),
  };
  return { s, body: () => (body === null ? null : (JSON.parse(body) as RollbackJournal)) };
}

/** What a run loading `segment` proves for `record` of T from `fromId`. */
function vouchesFor(segment: RollbackJournalSegment, fromId: string, record: ResourceState, logicalId = 'T') {
  const moves: RevisionMoves = new Map();
  loadSegmentMoves(moves, segment);
  return replayMovesOf(moves).recreatedFrom?.(logicalId, fromId, record) === true;
}

describe('the journal keeps a link with its token, and the token decides (#9741)', () => {
  it('a pop carries the link, token and prevToken onto the older segment, in a v2 body', async () => {
    const link = { T: { A: { to: 'C', token: 't2', prevToken: 't1' } } };
    const j = store([seg(1, []), seg(2, [], link)]);
    await popRollbackJournalSegment.call(j.s as never, 'S', 'us-east-1');
    const after = j.body()!;
    expect(after.journalVersion).toBe(2);
    expect(after.segments).toHaveLength(1);
    expect(after.segments[0]!.provenCopies).toEqual(link);
  });

  it('a loaded link vouches for the record with its token only', async () => {
    const j = store([seg(1, [], { T: { A: { to: 'C', token: 't1' } } })]);
    const [loaded] = (await j.s.loadRollbackJournal())!.segments;
    expect(vouchesFor(loaded!, 'A', rec('C', 't1'))).toBe(true);
    expect(vouchesFor(loaded!, 'A', rec('C')), 'the id recreated by a later writer').toBe(false);
    expect(vouchesFor(loaded!, 'A', rec('C', 't9')), "another re-create's token").toBe(false);
    expect(vouchesFor(loaded!, 'A', rec('C', 't1', 'B')), 'a token minted for another id').toBe(false);
    expect(vouchesFor(loaded!, 'A', rec('C', 't1'), 'U'), 'another logical id').toBe(false);
  });

  it('a newer op naming the copy id voids nothing: the link stays, and still asks the token', async () => {
    const j = store([seg(1, [], { T: { A: { to: 'C', token: 't1' } } }), seg(2, ['C'])]);
    await popRollbackJournalSegment.call(j.s as never, 'S', 'us-east-1');
    const [older] = j.body()!.segments;
    expect(older!.provenCopies).toEqual({ T: { A: { to: 'C', token: 't1' } } });
    expect(vouchesFor(older!, 'A', rec('C', 't1'))).toBe(true);
    expect(vouchesFor(older!, 'A', rec('C'))).toBe(false);
  });

  it('two sources for one copy id: each vouches for its own token only', () => {
    const segment = seg(1, [], { T: { A: { to: 'C', token: 't1' } }, U: { D: { to: 'C', token: 't2' } } });
    expect(vouchesFor(segment, 'A', rec('C', 't1'))).toBe(true);
    expect(vouchesFor(segment, 'A', rec('C', 't2'))).toBe(false);
    expect(vouchesFor(segment, 'D', rec('C', 't2'), 'U')).toBe(true);
    expect(vouchesFor(segment, 'D', rec('C', 't1'), 'U')).toBe(false);
  });

  it('a drop on disk and the same drop in memory carry the link to the older segment', async () => {
    const link = { T: { A: { to: 'C', token: 't1' } } };
    const segments = [seg(1, []), seg(2, ['Z']), seg(3, [], link, pending)];
    const inMemory = withoutPendingParentSegments(segments);
    expect(inMemory.map((s) => s.provenCopies)).toEqual([undefined, link]);
    const j = store(segments);
    await dropRollbackJournalSegments.call(j.s as never, 'S', 'us-east-1', (s) => s.reason === NESTED_PENDING_PARENT_REASON);
    expect(j.body()!.segments.map((s) => s.provenCopies)).toEqual([undefined, link]);
  });

  it('a carry merges both segments, the newer link winning for one source id', () => {
    const older = seg(1, [], { T: { A: { to: 'C', token: 't1' }, D: { to: 'E', token: 't3' } } });
    carryEvidence(seg(2, [], { T: { A: { to: 'F', token: 't2' } } }), older);
    expect(older.provenCopies).toEqual({ T: { A: { to: 'F', token: 't2' }, D: { to: 'E', token: 't3' } } });
    expect(vouchesFor(older, 'A', rec('C', 't1')), 'the overwritten link').toBe(false);
    expect(vouchesFor(older, 'A', rec('F', 't2'))).toBe(true);
  });

  it('a legacy recreatedCopies link is carried but never vouches', () => {
    const older = seg(1, []);
    carryEvidence(seg(2, [], undefined, { recreatedCopies: { T: { A: 'C' } } }), older);
    expect(older.recreatedCopies).toEqual({ T: { A: 'C' } });
    expect(vouchesFor(older, 'A', rec('C'))).toBe(false);
    expect(vouchesFor(older, 'A', rec('C', 'any-token'))).toBe(false);
  });
});

describe('chains and recurring ids (#9741)', () => {
  const chain = { T: { A: { to: 'B', token: 't1' }, B: { to: 'C', token: 't2', prevToken: 't1' } } };

  it('a chain vouches through prevToken; a hop from another incarnation of B does not', () => {
    expect(vouchesFor(seg(1, [], chain), 'A', rec('C', 't2'))).toBe(true);
    const broken = { T: { A: { to: 'B', token: 't1' }, B: { to: 'C', token: 't2', prevToken: 't0' } } };
    expect(vouchesFor(seg(1, [], broken), 'A', rec('C', 't2'))).toBe(false);
    // From B itself, the second hop alone is the proof.
    expect(vouchesFor(seg(1, [], broken), 'B', rec('C', 't2'))).toBe(true);
  });

  it('A -> B -> A: the id returns with a fresh token only through a re-create; a tokenless return proves nothing', () => {
    const cycle = { T: { A: { to: 'B', token: 't1' }, B: { to: 'A', token: 't2', prevToken: 't1' } } };
    expect(vouchesFor(seg(1, [], cycle), 'A', rec('A', 't2'))).toBe(true);
    expect(vouchesFor(seg(1, [], cycle), 'A', rec('A'))).toBe(false);
    expect(vouchesFor(seg(1, [], cycle), 'A', rec('A', 't1'))).toBe(false);
    expect(vouchesFor(seg(1, [], cycle), 'A', rec('B', 't3'))).toBe(false);
  });

  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])(
    'a copy id named %s survives JSON and vouches only with its token',
    async (id) => {
      const j = store([seg(1, []), seg(2, [], { T: { A: { to: id, token: 't1' } } })]);
      await popRollbackJournalSegment.call(j.s as never, 'S', 'us-east-1');
      const [older] = (await j.s.loadRollbackJournal())!.segments;
      expect(vouchesFor(older!, 'A', rec(id, 't1'))).toBe(true);
      expect(vouchesFor(older!, 'A', rec(id))).toBe(false);
    }
  );
});
