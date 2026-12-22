import { describe, expect, it } from 'vite-plus/test';
import { NON_ENGLISH_RE as BODY_RE } from '../../../scripts/check-gh-body-english.js';
import { NON_ENGLISH_RE as DIFF_RE } from '../../../scripts/check-pr-non-english-text.js';

describe('the two non-English character classes cannot drift apart', () => {
  it('are the same pattern, flags included', () => {
    expect(DIFF_RE.source).toBe(BODY_RE.source);
    expect(DIFF_RE.flags).toBe(BODY_RE.flags);
  });

  it('still cover every writing system the retired hooks did', () => {
    // Boundaries are spelled out: deriving them from the constant would let a narrowed range pass.
    const boundaries: ReadonlyArray<readonly [string, number, number]> = [
      ['CJK punctuation', 0x3000, 0x303f],
      ['hiragana', 0x3040, 0x309f],
      ['katakana', 0x30a0, 0x30ff],
      ['CJK ideographs', 0x4e00, 0x9fff],
      ['hangul syllables', 0xac00, 0xd7af],
    ];
    for (const [name, lo, hi] of boundaries) {
      for (const cp of [lo, hi]) {
        const ch = String.fromCodePoint(cp);
        expect(DIFF_RE.test(ch), `${name} U+${cp.toString(16)} must be blocked (diff side)`).toBe(
          true,
        );
        expect(BODY_RE.test(ch), `${name} U+${cp.toString(16)} must be blocked (body side)`).toBe(
          true,
        );
      }
    }
  });

  it('still pass typography, which is NOT a writing system', () => {
    for (const ch of ['—', '’', '“', '─', '→', 'é']) {
      expect(DIFF_RE.test(ch), `U+${ch.codePointAt(0)!.toString(16)} must pass (diff side)`).toBe(
        false,
      );
      expect(BODY_RE.test(ch), `U+${ch.codePointAt(0)!.toString(16)} must pass (body side)`).toBe(
        false,
      );
    }
  });
});
