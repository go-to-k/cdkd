import { describe, it, expect } from 'vite-plus/test';
import {
  deleteIndeterminateGuards,
  withIndeterminateGuard,
} from '../../../src/deployment/delete-outcome.js';
import type { ResourceDeleteResult } from '../../../src/types/resource.js';

const GUARD = { guard: 'cc-delete-region-identity', reason: 'probe denied' };

describe('withIndeterminateGuard (issue #2301)', () => {
  it('leaves a `void` return UNTOUCHED when there is no guard to carry', () => {
    expect(withIndeterminateGuard(undefined, undefined)).toBeUndefined();
  });

  it('leaves an existing outcome untouched when there is no guard to carry', () => {
    const skipped: ResourceDeleteResult = { outcome: 'skipped', reason: 'bad id' };
    expect(withIndeterminateGuard(skipped, undefined)).toBe(skipped);
  });

  it('promotes a `void` return to a `deleted` outcome carrying the guard', () => {
    const result = withIndeterminateGuard(undefined, GUARD);
    expect(result).toEqual({ outcome: 'deleted', indeterminateGuards: [GUARD] });
  });

  it('KEEPS a `skipped` outcome and its reason while attaching the guard', () => {
    const result = withIndeterminateGuard({ outcome: 'skipped', reason: 'bad id' }, GUARD);
    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'bad id',
      indeterminateGuards: [GUARD],
    });
  });

  it('does not THROW when an untyped producer set a NON-ARRAY field', () => {
    const result = withIndeterminateGuard(
      { outcome: 'deleted', indeterminateGuards: 42 } as unknown as ResourceDeleteResult,
      GUARD
    );
    expect(deleteIndeterminateGuards(result)).toEqual([GUARD]);
  });

  it('APPENDS rather than replacing, so two guards on one delete both survive', () => {
    const second = { guard: 'some-other-guard', reason: 'also could not answer' };
    const first = withIndeterminateGuard(undefined, GUARD);
    expect(deleteIndeterminateGuards(withIndeterminateGuard(first, second))).toEqual([
      GUARD,
      second,
    ]);
  });
});

describe('deleteIndeterminateGuards (issue #2301)', () => {
  it('is EMPTY for the back-compat `void` return and for a plain deleted outcome', () => {
    expect(deleteIndeterminateGuards(undefined)).toEqual([]);
    expect(deleteIndeterminateGuards({ outcome: 'deleted' })).toEqual([]);
    expect(deleteIndeterminateGuards({ outcome: 'skipped', reason: 'bad id' })).toEqual([]);
  });

  it('returns the guards a provider reported', () => {
    expect(deleteIndeterminateGuards({ outcome: 'deleted', indeterminateGuards: [GUARD] })).toEqual(
      [GUARD]
    );
  });

  it('TRIMS, so a padded value cannot land verbatim in the durable event store', () => {
    const padded = { guard: '  cc-delete-region-identity  ', reason: '\tprobe denied\n' };
    expect(
      deleteIndeterminateGuards({
        outcome: 'deleted',
        indeterminateGuards: [padded],
      } as ResourceDeleteResult)
    ).toEqual([GUARD]);
  });

  it('DROPS a malformed entry instead of defaulting it, and keeps its well-formed siblings', () => {
    const raw = [
      GUARD,
      null,
      'not-an-object',
      { guard: 'no-reason' },
      { reason: 'no-guard' },
      { guard: 42, reason: 'non-string guard' },
      { guard: 'non-string-reason', reason: { nested: true } },
      { guard: '   ', reason: 'blank guard' },
      { guard: 'blank-reason', reason: '   ' },
    ];
    expect(
      deleteIndeterminateGuards({
        outcome: 'deleted',
        indeterminateGuards: raw,
      } as unknown as ResourceDeleteResult)
    ).toEqual([GUARD]);
  });

  it('does NOT THROW on a non-array field, which a `.length` read would', () => {
    expect(
      deleteIndeterminateGuards({
        outcome: 'deleted',
        indeterminateGuards: 'not-an-array',
      } as unknown as ResourceDeleteResult)
    ).toEqual([]);
  });
});
