import { describe, it, expect } from 'vite-plus/test';
import { isWaitAbandonedError, markWaitAbandoned } from '../../../src/provisioning/wait-abandoned.js';

function wrapped(depth: number): Error {
  let error: Error = markWaitAbandoned(new Error('abandoned'));
  for (let i = 0; i < depth; i++) {
    error = Object.assign(new Error(`wrapper ${i}`), { cause: error });
  }
  return error;
}

describe('markWaitAbandoned / isWaitAbandonedError', () => {
  it('recognises a directly marked error', () => {
    expect(isWaitAbandonedError(markWaitAbandoned(new Error('x')))).toBe(true);
  });

  it('refuses an unmarked error', () => {
    expect(isWaitAbandonedError(new Error('x'))).toBe(false);
  });

  it.each([1, 2, 3, 4])('walks %i cause hop(s) — the shape production actually produces', (depth) => {
    expect(isWaitAbandonedError(wrapped(depth))).toBe(true);
  });

  it('stops at the bound rather than walking forever', () => {
    // The bound must equal the one in `retryable-errors/marks.ts`.
    expect(isWaitAbandonedError(wrapped(4))).toBe(true);
    expect(isWaitAbandonedError(wrapped(5))).toBe(false);
  });

  it('terminates on a cyclic cause chain', () => {
    const a = new Error('a') as Error & { cause?: unknown };
    const b = new Error('b') as Error & { cause?: unknown };
    a.cause = b;
    b.cause = a;
    expect(isWaitAbandonedError(a)).toBe(false);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'not an error'],
    ['a plain object', { message: 'x' }],
  ])('refuses %s without throwing', (_label, value) => {
    expect(isWaitAbandonedError(value)).toBe(false);
  });

  it('returns a FROZEN error unmarked rather than throwing', () => {
    const frozen = Object.freeze(new Error('frozen'));
    expect(() => markWaitAbandoned(frozen)).not.toThrow();
    expect(isWaitAbandonedError(markWaitAbandoned(frozen))).toBe(false);
  });

  it('marks with a NON-ENUMERABLE property', () => {
    // `propertyIsEnumerable` is needed: `Object.keys` and `JSON.stringify` skip symbol keys either
    // way.
    const error = markWaitAbandoned(new Error('x'));
    expect(error.propertyIsEnumerable(Symbol.for('cdkd.waitAbandoned'))).toBe(false);
    expect(Object.getOwnPropertySymbols(error)).toContain(Symbol.for('cdkd.waitAbandoned'));
  });

  it('marks the INSTANCE, never a shared prototype', () => {
    class Custom extends Error {}
    const one = markWaitAbandoned(new Custom('one'));
    const two = new Custom('two');
    expect(isWaitAbandonedError(one)).toBe(true);
    expect(isWaitAbandonedError(two)).toBe(false);
  });
});
