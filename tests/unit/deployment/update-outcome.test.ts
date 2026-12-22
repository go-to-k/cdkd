import { describe, it, expect } from 'vite-plus/test';
import {
  updatePartialMessage,
  updatePartialReason,
} from '../../../src/deployment/update-outcome.js';

describe('updatePartialReason (issue #1819)', () => {
  it('returns the reason for a partial update', () => {
    expect(
      updatePartialReason({
        physicalId: 'new-arn',
        wasReplaced: true,
        outcome: 'partial',
        reason: 'old certificate old-arn is still in use',
      })
    ).toBe('old certificate old-arn is still in use');
  });

  it('returns undefined for an explicit clean update', () => {
    expect(
      updatePartialReason({ physicalId: 'arn', wasReplaced: false, outcome: 'updated' })
    ).toBeUndefined();
  });

  it('returns undefined when the provider omits the outcome entirely', () => {
    expect(updatePartialReason({ physicalId: 'arn', wasReplaced: false })).toBeUndefined();
  });

  it('returns undefined for an absent result', () => {
    expect(updatePartialReason(undefined)).toBeUndefined();
  });

  it('never returns undefined for something that said partial', () => {
    const untyped = { physicalId: 'arn', wasReplaced: true, outcome: 'partial' } as unknown as {
      physicalId: string;
      wasReplaced: boolean;
      outcome: 'partial';
      reason: string;
    };
    const reason = updatePartialReason(untyped);
    expect(reason).toBeDefined();
    expect(reason).toContain('without a reason');
  });

  it('does not crash on a NON-STRING reason from an untyped producer', () => {
    const untyped = { physicalId: 'p', wasReplaced: true, outcome: 'partial', reason: 42 };
    expect(() => updatePartialReason(untyped as never)).not.toThrow();
    expect(updatePartialReason(untyped as never)).toContain('without a reason');
  });

  it('treats a whitespace-only reason as absent, and trims a padded one', () => {
    const blank = { physicalId: 'p', wasReplaced: true, outcome: 'partial', reason: '   ' };
    expect(updatePartialReason(blank as never)).toContain('without a reason');

    const padded = { physicalId: 'p', wasReplaced: true, outcome: 'partial', reason: '  x  ' };
    expect(updatePartialReason(padded as never)).toBe('x');
  });
});

describe('updatePartialMessage', () => {
  it('renders the destroy-path shape without claiming the row was skipped', () => {
    const line = updatePartialMessage('old certificate arn:x is still in use');
    expect(line).toBe('partial (old certificate arn:x is still in use)');
    expect(line).not.toContain('skipped');
  });
});
