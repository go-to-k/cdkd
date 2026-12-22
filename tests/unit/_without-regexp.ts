/**
 * Refuses the constructor instead of timing out: catastrophic backtracking blocks the event loop.
 * Regex literals still work.
 */
import { vi } from 'vite-plus/test';

export const REGEXP_REFUSED = 'a RegExp was compiled';

export const PATHOLOGICAL_PATTERN = '*a*a*a*a*a*a*a*a*b';

export function withoutRegExp<T>(fn: () => T): { value: T; regexCalls: number } {
  const constructor = vi.spyOn(globalThis, 'RegExp').mockImplementation(function refuse(): never {
    // Must be a `function`: an arrow is not constructible, so `new RegExp` would throw a TypeError
    // instead.
    throw new Error(REGEXP_REFUSED);
  });
  try {
    const value = fn();
    return { value, regexCalls: constructor.mock.calls.length };
  } finally {
    constructor.mockRestore();
  }
}
