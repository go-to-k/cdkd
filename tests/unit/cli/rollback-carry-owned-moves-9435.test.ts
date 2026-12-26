/**
 * go-to-k/cdkd#9435: `cdkd rollback` carries the moves of reversals that ran
 * onto the older segment as `ownedMoves`, apart from the re-point moves, in
 * the write that pops the newer one.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { popCarryingMoves } from '../../../src/cli/commands/rollback/deferred-readers.js';
import {
  addRestoredMoves,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';

describe('popCarryingMoves (#9435)', () => {
  it('passes the owned moves beside the re-point moves', async () => {
    const backend = { popRollbackJournalSegment: vi.fn().mockResolvedValue(1) };
    const moves: RevisionMoves = new Map([['H', new Map([['h-old-0001', 'h-held-0002']])]]);
    addRestoredMoves(moves, { R: { 'r-old-0001': 'r-new-0002' } }, { R: { 'r-old-0001': 'r-new-0002' } });
    await popCarryingMoves(backend, 'S', 'us-east-1', moves, new Set());
    expect(backend.popRollbackJournalSegment).toHaveBeenCalledWith(
      'S',
      'us-east-1',
      { H: { 'h-old-0001': 'h-held-0002' }, R: { 'r-old-0001': 'r-new-0002' } },
      new Set(),
      { R: { 'r-old-0001': 'r-new-0002' } }
    );
  });
});
