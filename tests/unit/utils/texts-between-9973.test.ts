import fc from 'fast-check';
import { describe, expect, it } from 'vite-plus/test';
import { escapeRegExp, textsBetween } from '../../../src/utils/regexp.js';

const text = fc
  .array(fc.constantFrom('a', 'b', '.', '\n'), { maxLength: 8 })
  .map((parts) => parts.join(''));
const literals = fc.array(
  fc.array(fc.constantFrom('a', 'b', '.', '\n'), { maxLength: 2 }).map((parts) => parts.join('')),
  { minLength: 1, maxLength: 4 }
);
const MODES = [
  { group: '([\\s\\S]*?)', options: { min: 0 } },
  { group: '([\\s\\S]+?)', options: { min: 1 } },
  { group: '([\\s\\S]*)', options: { min: 0, longest: true } },
  { group: '([\\s\\S]+)', options: { min: 1, longest: true } },
] as const;

describe('textsBetween (#9973)', () => {
  it.each(MODES)('answers as the expression $group does', ({ group, options }) => {
    let matched = 0;
    fc.assert(
      fc.property(literals, text, fc.array(text, { maxLength: 4 }), (around, any, fills) => {
        const built = around.map((literal, i) => literal + (fills[i] ?? 'a')).join('');
        for (const value of [any, around.join(''), built, around.join('ab')]) {
          const expected = new RegExp(`^${around.map(escapeRegExp).join(group)}$`)
            .exec(value)
            ?.slice(1);
          if (expected) matched += 1;
          expect(textsBetween(around, value, options)).toEqual(expected);
        }
      }),
      { numRuns: 3000 }
    );
    expect(matched).toBeGreaterThan(1000);
  });

  it('takes literals a RegExp refuses', () => {
    const long = '{"text":"'.padEnd(200_000, 'x');
    expect(() => new RegExp(`^${long}$`).test('')).toThrow('too large');
    expect(textsBetween([long, '"}'], `${long}value"}`, { min: 1 })).toEqual(['value']);
    expect(textsBetween([long, '"}'], `${long}"}`, { min: 1 })).toBeUndefined();
  });
});
