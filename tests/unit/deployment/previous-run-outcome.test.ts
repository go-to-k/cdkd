/**
 * go-to-k/cdkd#8143: the outcome every "previous deploy" message names comes
 * from the journal segments' recorded reasons. Walks every reason the union
 * holds (the `Record` will not compile without a new one), single and mixed.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  PREVIOUS_RUN_OUTCOME,
  UNKNOWN_OUTCOME,
  previousRunOutcome,
} from '../../../src/deployment/previous-run-outcome.js';
import type { RollbackSegmentReason } from '../../../src/types/rollback-journal.js';

const REASONS = Object.keys(PREVIOUS_RUN_OUTCOME) as RollbackSegmentReason[];

describe('previousRunOutcome (go-to-k/cdkd#8143)', () => {
  it('covers the reasons cdkd writes today', () => {
    expect([...REASONS].sort()).toEqual(
      [
        'auto-rollback-clean',
        'auto-rollback-started',
        'interrupted',
        'nested-pending-parent',
        'no-rollback-failure',
      ].sort()
    );
  });

  it('gives each reason its own outcome', () => {
    const phrases = REASONS.map((r) => PREVIOUS_RUN_OUTCOME[r]);
    expect(new Set([...phrases, UNKNOWN_OUTCOME]).size).toBe(phrases.length + 1);
  });

  it.each(REASONS)('%s: says "rolled back" only for a clean automatic rollback', (reason) => {
    const said = previousRunOutcome([{ reason }, { reason }]);
    expect(said).toBe(PREVIOUS_RUN_OUTCOME[reason]);
    expect(/\bwas (automatically )?rolled back\b/.test(said)).toBe(reason === 'auto-rollback-clean');
  });

  it('names a --no-rollback failure as not rolled back', () => {
    expect(previousRunOutcome([{ reason: 'no-rollback-failure' }])).toBe('failed and was not rolled back');
  });

  it.each(
    REASONS.flatMap((a) => REASONS.filter((b) => b !== a).map((b) => [a, b] as const))
  )('mixed %s + %s: claims no single outcome', (a, b) => {
    expect(previousRunOutcome([{ reason: a }, { reason: b }])).toBe(UNKNOWN_OUTCOME);
  });

  it.each([['from-a-newer-cdkd'], ['constructor'], ['toString'], [undefined], [7]])(
    'an unknown reason %s: claims no rollback',
    (reason) => {
      expect(previousRunOutcome([{ reason: reason as unknown as RollbackSegmentReason }])).toBe(
        UNKNOWN_OUTCOME
      );
    }
  );

  it('no segments: claims no outcome', () => {
    expect(previousRunOutcome([])).toBe(UNKNOWN_OUTCOME);
  });
});
