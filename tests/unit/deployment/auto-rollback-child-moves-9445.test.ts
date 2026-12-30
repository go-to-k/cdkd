import { describe, expect, it, vi } from 'vite-plus/test';
import { settleNestedChildrenAfterCleanRollback } from '../../../src/deployment/deploy-engine/rollback/settle.js';
import { nestedChildStackName } from '../../../src/deployment/nested-child-journal.js';
import {
  replayMovesOf,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';

describe("the automatic rollback's settled nested drop (#9445)", () => {
  it("carries the child's re-create links and refused ids in the drop's own write", async () => {
    const child = nestedChildStackName('Root', 'Child');
    const moves: RevisionMoves = new Map();
    replayMovesOf(moves).noteRecreated?.(
      { T: { physicalId: 'topic-c' } as never },
      { logicalId: 'T', fromId: 'topic-d', createdId: 'topic-c', replacedId: 'topic-e' }
    );
    const dropRollbackJournalSegments = vi.fn(async () => 1);
    await settleNestedChildrenAfterCleanRollback(
      {
        stateBackend: { dropRollbackJournalSegments },
        lockManager: {
          acquireLockWithRetry: vi.fn(async () => true),
          releaseLock: vi.fn(async () => undefined),
        },
        stackRegion: 'us-east-1',
        options: { eventRecorder: { runId: 'r' } },
        logger: { debug: vi.fn(), warn: vi.fn() },
      } as never,
      'Root',
      new Map([['Child', new Map()]]),
      true,
      new Map([[child, moves]])
    );
    expect(dropRollbackJournalSegments).toHaveBeenCalledWith(
      child,
      'us-east-1',
      expect.any(Function),
      expect.objectContaining({ recreated: { T: { 'topic-d': 'topic-c' } } })
    );
  });
});
