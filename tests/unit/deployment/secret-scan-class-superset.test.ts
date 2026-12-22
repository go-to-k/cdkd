import { describe, it, expect } from 'vite-plus/test';
import { secretSafeKeyDisplay } from '../../../src/deployment/outputs-export-alias.js';
import { stripControlChars } from '../../../src/utils/regexp.js';
import { displaySafe } from '../../../src/utils/display-safe.js';

const SECRET = 'super-secret-plaintext-value';
const EXPR = '{{resolve:secretsmanager:my-secret:SecretString:password::}}';

function canonicalDeletes(ch: string): boolean {
  const shown = secretSafeKeyDisplay(`A${ch}B`, new Map());
  return shown.kind === 'safe' && shown.text === 'AB';
}

describe('the canonical secret-scan class', () => {
  it('deletes every character stripControlChars deletes', () => {
    const missed: string[] = [];
    let covered = 0;
    for (let cp = 0; cp <= 0xffff; cp++) {
      const ch = String.fromCodePoint(cp);
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      if (stripControlChars(ch) !== '') continue;
      covered++;
      if (!canonicalDeletes(ch)) missed.push(`U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
    }
    expect(covered).toBeGreaterThanOrEqual(40);
    expect(missed).toEqual([]);
  });

  it('deletes every character displaySafe replaces', () => {
    const missed: string[] = [];
    let covered = 0;
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      // Compare with the input, probing mid-word: `displaySafe` trims, and a literal space already
      // looks like a replacement.
      if (displaySafe(`A${ch}B`) === `A${ch}B`) continue;
      covered++;
      if (!canonicalDeletes(ch)) missed.push(`U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
    }
    expect(covered).toBeGreaterThanOrEqual(40);
    expect(missed).toEqual([]);
  });

  it('no character in the class can rejoin a split secret in the printed text', () => {
    const secrets = new Map([[SECRET, EXPR]]);
    const leaked: string[] = [];
    let probed = 0;
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      if (!canonicalDeletes(ch)) continue;
      probed++;
      const key = `alias-${SECRET.slice(0, 5)}${ch}${SECRET.slice(5)}-suffix`;
      const shown = secretSafeKeyDisplay(key, secrets);
      if (shown.kind !== 'masked' || shown.text !== `alias-***-suffix`) {
        leaked.push(`U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
      }
    }
    expect(probed).toBeGreaterThanOrEqual(120);
    expect(leaked).toEqual([]);
  });

  it('deletes every Default_Ignorable_Code_Point, which is the property it claims', () => {
    const missed: string[] = [];
    let covered = 0;
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      if (!/\p{Default_Ignorable_Code_Point}/u.test(ch)) continue;
      covered++;
      if (!canonicalDeletes(ch)) missed.push(`U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
    }
    expect(covered).toBeGreaterThanOrEqual(20);
    expect(missed).toEqual([]);
  });

  it('U+034F is deleted -- the character the hand-listed class missed', () => {
    const secrets = new Map([[SECRET, EXPR]]);
    const key = `alias-${SECRET.slice(0, 5)}\u034f${SECRET.slice(5)}-suffix`;
    expect(secretSafeKeyDisplay(key, secrets)).toEqual({
      kind: 'masked',
      text: 'alias-***-suffix',
    });
  });

  it('deletes the ENCLOSING marks, which render at zero advance width', () => {
    const secrets = new Map([[SECRET, EXPR]]);
    for (const mark of ['\u20dd', '\u0488']) {
      expect(/\p{Me}/u.test(mark)).toBe(true);
      const key = `alias-${SECRET.slice(0, 5)}${mark}${SECRET.slice(5)}-suffix`;
      expect(secretSafeKeyDisplay(key, secrets)).toEqual({
        kind: 'masked',
        text: 'alias-***-suffix',
      });
    }
  });

  it('a NONSPACING mark is caught in detection space, not deleted from the printed one', () => {
    const secrets = new Map([[SECRET, EXPR]]);
    const key = `alias-${SECRET.slice(0, 5)}\u09bc${SECRET.slice(5)}-suffix`;
    expect(secretSafeKeyDisplay(key, secrets)).toEqual({ kind: 'withheld' });
    expect(canonicalDeletes('\u09bc')).toBe(false);
  });

  it('does NOT delete an ordinary visible character', () => {
    // Keep non-ASCII controls escaped (CI rejects literals); they catch a class that deletes
    // everything above U+007F.
    for (const ch of ['a', 'Z', '0', '-', '_', ':', '/', '\u00e9', '\u65e5']) {
      expect(canonicalDeletes(ch)).toBe(false);
    }
  });
});
