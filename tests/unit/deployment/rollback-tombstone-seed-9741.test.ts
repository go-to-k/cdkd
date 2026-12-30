import { describe, expect, it } from 'vite-plus/test';
import {
  loadSegmentMoves,
  recreatedCopiesSaver,
  replayMovesOf,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import { applyTombstones } from '../../../src/state/reused-copy-ids.js';
import type { RollbackJournalSegment } from '../../../src/types/rollback-journal.js';
import type { ResourceState } from '../../../src/types/state.js';

const rec = (physicalId: string): ResourceState =>
  ({ physicalId, resourceType: 'AWS::SNS::Topic', properties: {}, attributes: {}, dependencies: [] }) as ResourceState;
const seg = (recreatedCopies?: RollbackJournalSegment['recreatedCopies']): RollbackJournalSegment =>
  ({
    runId: 'r',
    timestamp: 1,
    reason: 'no-rollback-failure',
    initialDeploy: false,
    operations: [],
    ...(recreatedCopies && { recreatedCopies }),
  }) as RollbackJournalSegment;

describe('the journal tombstones bind the run that loads it (#9741)', () => {
  it("a re-create of this run onto a tombstoned copy id vouches for nothing", () => {
    const segment = seg();
    applyTombstones([segment], { 'topic-c': '' });
    const moves: RevisionMoves = new Map();
    loadSegmentMoves(moves, segment);
    const view = replayMovesOf(moves);
    view.noteRecreated?.({ T: rec('topic-c') }, { logicalId: 'T', fromId: 'topic-d', createdId: 'topic-c', replacedId: 'topic-e' });
    expect(view.recreatedFrom?.('T', 'topic-d', 'topic-c')).toBe(false);
  });

  it("a tombstone that keeps one logical id's own links refuses another's only", () => {
    const segment = seg();
    applyTombstones([segment], { 'topic-c': 'T' });
    const moves: RevisionMoves = new Map();
    loadSegmentMoves(moves, segment);
    const view = replayMovesOf(moves);
    view.noteOwned?.('U', 'topic-u', 'topic-c');
    view.noteOwned?.('T', 'topic-d', 'topic-c');
    expect(view.recreatedFrom?.('U', 'topic-u', 'topic-c')).toBe(false);
    expect(view.recreatedFrom?.('T', 'topic-d', 'topic-c')).toBe(true);
  });

  it('after a journal write throws (its outcome unknown), no carried link vouches', async () => {
    const moves: RevisionMoves = new Map();
    const segment = seg({ T: { 'topic-a': 'topic-c' } });
    const saver = recreatedCopiesSaver(
      {
        addRollbackJournalEvidence: async () => {
          throw new Error('test: acknowledgement lost');
        },
      },
      'S',
      'us-east-1',
      { warn: () => undefined }
    );
    saver.replaying(moves, segment);
    const view = replayMovesOf(moves);
    expect(view.recreatedFrom?.('T', 'topic-a', 'topic-c')).toBe(true);
    view.noteOwned?.('T', 'topic-x', 'topic-y');
    await saver.save();
    expect(view.recreatedFrom?.('T', 'topic-a', 'topic-c')).toBe(false);
    expect(view.recreatedFrom?.('T', 'topic-x', 'topic-y')).toBe(true);
  });

  it("a copy id the pop's own write voids stops vouching for the rest of the run", async () => {
    const moves: RevisionMoves = new Map();
    const segment = seg();
    const saver = recreatedCopiesSaver(
      { addRollbackJournalEvidence: async () => undefined },
      'S',
      'us-east-1',
      { warn: () => undefined }
    );
    saver.replaying(moves, segment);
    const view = replayMovesOf(moves);
    view.noteOwned?.('T', 'topic-a', 'topic-c');
    expect(view.recreatedFrom?.('T', 'topic-a', 'topic-c')).toBe(true);
    await saver.pop(
      {
        popRollbackJournalSegment: async (...args: unknown[]) => {
          (args[6] as { noteVoided?: (id: string) => void }).noteVoided?.('topic-c');
          return 1;
        },
      },
      moves,
      segment,
      {}
    );
    expect(view.recreatedFrom?.('T', 'topic-a', 'topic-c')).toBe(false);
  });
});
