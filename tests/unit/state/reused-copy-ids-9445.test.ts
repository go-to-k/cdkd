import { describe, expect, it } from 'vite-plus/test';
import {
  addTombstones,
  applyTombstones,
  evidenceBefore,
  sharedIds,
  unexplainedNames,
  voidReusedEvidence,
  voidsOnRemoval,
} from '../../../src/state/reused-copy-ids.js';

/** As a journal write: the names it voids become tombstones, and every link they void goes. */
function voidWrite(before: ReturnType<typeof evidenceBefore>, after: RollbackJournalSegment[]): void {
  const tombstones = {};
  addTombstones(tombstones, voidReusedEvidence(before, after));
  applyTombstones(after, tombstones);
}

/** As the load: a copy id two sources link to anywhere is tombstoned before any segment is read. */
function withoutJournalSharedCopies(segments: RollbackJournalSegment[]): void {
  const tombstones = {};
  addTombstones(tombstones, unexplainedNames(sharedIds(segments.map((s) => s.recreatedCopies))));
  applyTombstones(segments, tombstones);
}
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import { withoutPendingParentSegments } from '../../../src/cli/commands/rollback/superseded-segments.js';
import { NESTED_PENDING_PARENT_REASON } from '../../../src/deployment/nested-child-journal.js';
import { carryEvidence } from '../../../src/state/s3-state-backend/rollback-journal.js';

const seg = (
  timestamp: number,
  runId: string,
  names: string[],
  recreatedCopies?: RollbackJournalSegment['recreatedCopies'],
  extra: Partial<RollbackJournalSegment> = {}
): RollbackJournalSegment =>
  ({
    timestamp,
    runId,
    reason: 'no-rollback-failure',
    initialDeploy: false,
    operations: names.map((id) => ({ logicalId: 'X', changeType: 'CREATE', physicalId: id })),
    ...(recreatedCopies ? { recreatedCopies } : {}),
    ...extra,
  }) as RollbackJournalSegment;
const pending = { reason: NESTED_PENDING_PARENT_REASON } as Partial<RollbackJournalSegment>;
const deleteOf = (id: string, logicalId = 'X') =>
  ({ logicalId, changeType: 'DELETE', physicalId: id, previousState: { physicalId: id } }) as never;

describe('voidReusedEvidence (#9445)', () => {
  it('a removed newer op naming the copy voids the older link; another id keeps it', () => {
    const segments = [seg(1, 'a', [], { T: { A: 'C', D: 'E' } }), seg(2, 'b', ['C'])];
    const before = evidenceBefore(segments);
    const after = [segments[0]!];
    voidWrite(before, after);
    expect(after[0]!.recreatedCopies).toEqual({ T: { D: 'E' } });
  });

  it('a link the write carried down onto the older segment is kept', () => {
    const segments = [seg(1, 'a', []), seg(2, 'b', ['C'])];
    const before = evidenceBefore(segments);
    const after = [{ ...segments[0]!, recreatedCopies: { T: { A: 'C' } } }];
    voidWrite(before, after);
    expect(after[0]!.recreatedCopies).toEqual({ T: { A: 'C' } });
  });

  it('two segments under one key: any lost name voids the older link', () => {
    const older = seg(1, 'a', [], { T: { A: 'C' } });
    const segments = [older, seg(1, 'a', ['C'])];
    const before = evidenceBefore(segments);
    const after = [{ ...older }];
    voidWrite(before, after);
    expect(after[0]!.recreatedCopies).toBeUndefined();
  });

  it('in memory: a dropped op voids a link two segments older, past an unrelated one', () => {
    const out = withoutPendingParentSegments([
      seg(1, 'a', [], { T: { A: 'C' } }),
      seg(2, 'b', ['Z']),
      seg(3, 'c', [], undefined, { ...pending, operations: [deleteOf('C')] }),
      seg(4, 'd', ['C'], undefined, pending),
    ]);
    expect(out.map((s) => s.recreatedCopies)).toEqual([undefined, undefined]);
  });

  it('a batch drop: a link carried from a dropped segment is voided by a newer dropped op', () => {
    const segments = [
      seg(1, 'a', []),
      seg(2, 'b', [], { T: { A: 'C' } }, pending),
      seg(3, 'c', ['Z']),
      seg(4, 'd', [], undefined, { ...pending, operations: [deleteOf('C')] }),
      seg(5, 'e', ['C'], undefined, pending),
    ];
    expect(withoutPendingParentSegments(segments)[0]!.recreatedCopies).toBeUndefined();
    const before = evidenceBefore(segments);
    const after = [{ ...segments[0]! }, { ...segments[2]! }];
    carryEvidence(segments[1]!, after[0]);
    carryEvidence(segments[3]!, after[1]);
    carryEvidence(segments[4]!, after[1]);
    voidWrite(before, after);
    expect(after[0]!.recreatedCopies).toBeUndefined();
  });

  it('a link a newer segment also holds keeps its origin there, though that segment names the copy', () => {
    const segments = [seg(1, 'a', [], { T: { A: 'C' } }), seg(2, 'b', ['C'], { T: { A: 'C' } })];
    const before = evidenceBefore(segments);
    const after = [{ ...segments[0]! }];
    carryEvidence(segments[1]!, after[0]);
    voidWrite(before, after);
    expect(after[0]!.recreatedCopies).toEqual({ T: { A: 'C' } });
  });

  it("the same logical id's delete of the copy keeps the link; another logical id's voids it", () => {
    for (const [logicalId, kept] of [['T', true], ['U', false]] as const) {
      const segments = [
        seg(1, 'a', [], { T: { A: 'C' } }),
        seg(2, 'b', [], undefined, { operations: [deleteOf('C', logicalId)] }),
      ];
      const before = evidenceBefore(segments);
      const after = [{ ...segments[0]! }];
      voidWrite(before, after);
      expect(after[0]!.recreatedCopies, logicalId).toEqual(kept ? { T: { A: 'C' } } : undefined);
    }
  });

  it('a failed replacement that recorded no new id voids the link to its old id, even its own', () => {
    const failed = {
      logicalId: 'T',
      changeType: 'UPDATE',
      previousState: { physicalId: 'C' },
      oldDeletedBeforeCreate: true,
    } as never;
    const segments = [
      seg(1, 'a', [], { T: { A: 'C' } }),
      seg(2, 'b', [], undefined, { failedOperations: [failed] }),
    ];
    const after = [{ ...segments[0]! }];
    voidWrite(evidenceBefore(segments), after);
    expect(after[0]!.recreatedCopies).toBeUndefined();
    expect(withoutPendingParentSegments([seg(1, 'a', [], { T: { A: 'C' } }), seg(2, 'b', [], undefined, { ...pending, failedOperations: [failed] })])[0]!.recreatedCopies).toBeUndefined();
  });

  it('two re-creates under one id void each other on a drop; a chain through the id stays', () => {
    const out = withoutPendingParentSegments([
      seg(1, 'a', [], { T: { A: 'C', C: 'F' } }),
      seg(2, 'b', [], { T: { D: 'C' } }, pending),
    ]);
    expect(out[0]!.recreatedCopies).toEqual({ T: { C: 'F' } });
  });

  it("a failed delete-first replacement whose old copy the segment's rollback re-created keeps the chain", () => {
    const failed = {
      logicalId: 'T',
      changeType: 'UPDATE',
      previousState: { physicalId: 'C' },
      oldDeletedBeforeCreate: true,
    } as never;
    const segments = [
      seg(1, 'a', [], { T: { A: 'C' } }),
      seg(2, 'b', [], { T: { C: 'F' } }, { failedOperations: [failed] }),
    ];
    const after = [{ ...segments[0]! }];
    carryEvidence(segments[1]!, after[0]);
    voidWrite(evidenceBefore(segments), after);
    expect(after[0]!.recreatedCopies).toEqual({ T: { A: 'C', C: 'F' } });
  });

  it('a failed delete-first replacement on one id, re-created elsewhere, keeps the chain; saving that restore voids nothing', () => {
    const failed = {
      logicalId: 'T',
      changeType: 'UPDATE',
      physicalId: 'C',
      previousState: { physicalId: 'C' },
      oldDeletedBeforeCreate: true,
    } as never;
    const segments = [
      seg(1, 'a', [], { T: { A: 'C' } }),
      seg(2, 'b', [], { T: { C: 'F' } }, { failedOperations: [failed] }),
    ];
    const popped = [{ ...segments[0]! }];
    carryEvidence(segments[1]!, popped[0]);
    voidWrite(evidenceBefore(segments), popped);
    expect(popped[0]!.recreatedCopies).toEqual({ T: { A: 'C', C: 'F' } });
    const unsaved = [seg(1, 'a', [], { T: { A: 'C' } }), seg(2, 'b', [], undefined, { failedOperations: [failed] })];
    const saved = [{ ...unsaved[0]! }, { ...unsaved[1]!, recreatedCopies: { T: { C: 'F' } } }];
    voidWrite(evidenceBefore(unsaved), saved);
    expect(saved[0]!.recreatedCopies).toEqual({ T: { A: 'C' } });
  });

  it("the run's unexplained id voids an identical link on an older segment too", () => {
    const segments = [seg(1, 'a', [], { T: { A: 'C', D: 'E' } }), seg(2, 'b', [], { T: { A: 'C' } })];
    const before = evidenceBefore(segments);
    voidsOnRemoval(before, [1], ['C']);
    const after = [{ ...segments[0]! }];
    voidWrite(before, after);
    expect(after[0]!.recreatedCopies).toEqual({ T: { D: 'E' } });
  });

  it('two sources for one copy in the newer segment void the older link to it as well', () => {
    const segments = [seg(1, 'a', [], { T: { A: 'C' } }), seg(2, 'b', [], { T: { D: 'C', E: 'C' } })];
    const after = [{ ...segments[0]! }];
    carryEvidence(segments[1]!, after[0]);
    voidWrite(evidenceBefore(segments), after);
    expect(after[0]!.recreatedCopies).toBeUndefined();
  });

  it('a link a write overwrites still counts as a source for the copy it named', () => {
    const segments = [seg(1, 'a', [], { T: { A: 'C', D: 'C' } }), seg(2, 'b', [], { T: { D: 'F' } })];
    const after = [{ ...segments[0]! }];
    carryEvidence(segments[1]!, after[0]);
    voidWrite(evidenceBefore(segments), after);
    expect(after[0]!.recreatedCopies).toEqual({ T: { D: 'F' } });
  });
});

describe('withoutJournalSharedCopies (#9445)', () => {
  it.each<[string, Record<string, Record<string, string>>[]]>([
    ['older segment read after the newer', [{ T: { D: 'C' } }, { T: { A: 'C' } }]],
    ['another logical id', [{ T: { A: 'C' } }, { U: { D: 'C' } }]],
    ['one segment', [{ T: { A: 'C', D: 'C' } }]],
  ])('two sources for one copy anywhere void every link to it at load (%s)', (_, maps) => {
    const segments = maps.map((links, i) => seg(i + 1, `r${i}`, [], { ...links, K: { G: 'H' } }));
    withoutJournalSharedCopies(segments);
    expect(segments.map((segment) => segment.recreatedCopies)).toEqual(maps.map(() => ({ K: { G: 'H' } })));
  });

  it('a link carried down onto an older segment is one source', () => {
    const segments = [seg(1, 'a', [], { T: { A: 'C' } }), seg(2, 'b', [], { T: { A: 'C' } })];
    withoutJournalSharedCopies(segments);
    expect(segments.map((segment) => segment.recreatedCopies)).toEqual([{ T: { A: 'C' } }, { T: { A: 'C' } }]);
  });
});
