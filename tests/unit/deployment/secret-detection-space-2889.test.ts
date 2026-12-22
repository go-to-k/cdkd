import { describe, it, expect } from 'vite-plus/test';
import {
  exportNameSecretExposure,
  exportAliasCollisionWarning,
  secretBearingExportNameWarning,
  secretSafeKeyDisplay,
  WITHHELD_NAME_DISPLAY,
} from '../../../src/deployment/outputs-export-alias.js';

const SECRET = 'super-secret-plaintext-value';
const EXPR = '{{resolve:secretsmanager:my-secret:SecretString:password::}}';

const MN = /\p{Mn}/u;
const ACUTE = String.fromCharCode(0x0301);
const PRINTED_CLASS = /[\p{Cc}\p{Cf}\p{Me}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * Pre-change `secretsPresentIn`, copied rather than imported so the baseline does not move with
 * the code.
 */
function preChangeVerdict(text: string, secrets: ReadonlyMap<string, string>): Set<string> {
  const untrimmed = text.replace(PRINTED_CLASS, '');
  const haystacks = [untrimmed.trim(), untrimmed];
  const hits = new Set<string>();
  for (const plaintext of secrets.keys()) {
    const needle = plaintext.replace(PRINTED_CLASS, '');
    const canonicalHit = haystacks.some(
      (h) => h === needle || (needle.length >= 4 && h.includes(needle))
    );
    const rawHit = plaintext.length >= 4 && text.includes(plaintext);
    if (canonicalHit || rawHit) hits.add(plaintext);
  }
  return hits;
}

function shippedVerdict(text: string, secrets: Map<string, string>): Set<string> {
  return new Set(exportNameSecretExposure(text, new Map(), secrets)?.keys() ?? []);
}

function hex(cp: number): string {
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

function nonspacingMarks(): number[] {
  const out: number[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (MN.test(String.fromCodePoint(cp))) out.push(cp);
  }
  return out;
}

describe('secret detection space (issue #2889)', () => {
  const marks = nonspacingMarks();

  it('the issue reproduction: U+09BC inside a recorded secret is detected and not printed', () => {
    const secrets = new Map([['hunter2secret', EXPR]]);
    const name = 'pre-hunter2\u09bcsecret-post';
    expect(exportNameSecretExposure(name, new Map(), secrets)).toEqual(
      new Map([['hunter2secret', EXPR]])
    );
    expect(secretSafeKeyDisplay(name, secrets)).toEqual({ kind: 'withheld' });
  });

  it('EVERY nonspacing mark splitting a secret is detected, and the name is never printed', () => {
    const secrets = new Map([[SECRET, EXPR]]);
    const missed: string[] = [];
    const printed: string[] = [];
    for (const cp of marks) {
      const key = `alias-${SECRET.slice(0, 5)}${String.fromCodePoint(cp)}${SECRET.slice(5)}-suffix`;
      if (exportNameSecretExposure(key, new Map(), secrets) === undefined) missed.push(hex(cp));
      const shown = secretSafeKeyDisplay(key, secrets);
      if (shown.kind === 'safe') printed.push(hex(cp));
      if (shown.kind === 'masked' && shown.text !== 'alias-***-suffix') printed.push(hex(cp));
    }
    expect(marks.length).toBeGreaterThanOrEqual(1800);
    expect(missed).toEqual([]);
    expect(printed).toEqual([]);
  });

  it('a name carrying marks and NO secret prints its marks unchanged', () => {
    const secrets = new Map([[SECRET, EXPR]]);
    const changed: string[] = [];
    let probed = 0;
    for (const cp of marks) {
      const mark = String.fromCodePoint(cp);
      if (mark.replace(PRINTED_CLASS, '') === '') continue;
      probed++;
      const key = `export-na${mark}me-x`;
      const shown = secretSafeKeyDisplay(key, secrets);
      if (shown.kind !== 'safe' || shown.text !== key) changed.push(hex(cp));
    }
    expect(probed).toBeGreaterThanOrEqual(1500);
    expect(changed).toEqual([]);
  });

  it('real non-Latin names keep their diacritics beside a populated corpus', () => {
    const secrets = new Map([[SECRET, EXPR]]);
    for (const name of [
      '\u0928\u092e\u0938\u094d\u0924\u0947-export',
      '\u05e9\u05c1\u05b8\u05dc\u05d5\u05b9\u05dd-export',
      'Vie\u0323\u0302t-export',
    ]) {
      expect(secretSafeKeyDisplay(name, secrets)).toEqual({ kind: 'safe', text: name });
      expect(exportNameSecretExposure(name, new Map(), secrets)).toBeUndefined();
    }
  });

  it('a name holding the secret contiguous AND mark-split is withheld, not half-masked', () => {
    const secrets = new Map([[SECRET, EXPR]]);
    const key = `${SECRET}-${SECRET.slice(0, 5)}\u0301${SECRET.slice(5)}`;
    expect(secretSafeKeyDisplay(key, secrets)).toEqual({ kind: 'withheld' });
  });

  it('a secret that CARRIES a mark is still masked where it occurs verbatim', () => {
    const marked = 'cafe\u0301-token-value';
    const secrets = new Map([[marked, EXPR]]);
    expect(secretSafeKeyDisplay(`x-${marked}-y`, secrets)).toEqual({
      kind: 'masked',
      text: 'x-***-y',
    });
    expect(exportNameSecretExposure('x-cafe-token-value-y', new Map(), secrets)).toBeDefined();
  });

  it('the stated COST: a marked secret refuses a name holding its unmarked skeleton', () => {
    const secrets = new Map([['cafe\u0301', EXPR]]);
    expect(exportNameSecretExposure('cafeteria-export', new Map(), secrets)).toBeDefined();
    const short = new Map([['ca\u0301t', EXPR]]);
    expect(exportNameSecretExposure('category-export', new Map(), short)).toBeUndefined();
  });

  it('the detection floor is the DETECTION needle, so marks cannot pad a short secret past it', () => {
    // Recorded as four characters but one in detection space: the floor must be measured on the
    // latter.
    const secrets = new Map([['a\u0301\u0302\u0303', EXPR]]);
    expect(exportNameSecretExposure('ApiGatewayEndpoint', new Map(), secrets)).toBeUndefined();
    expect(secretSafeKeyDisplay('ApiGatewayEndpoint', secrets)).toEqual({
      kind: 'safe',
      text: 'ApiGatewayEndpoint',
    });
  });

  it('both warnings that print a name withhold a mark-split one', () => {
    const secrets = new Map([[SECRET, EXPR]]);
    const split = `alias-${SECRET.slice(0, 5)}\u09bc${SECRET.slice(5)}`;
    const refusal = secretBearingExportNameWarning('Out', split, new Map(), secrets);
    expect(refusal).not.toContain(SECRET.slice(5));
    expect(refusal).not.toContain(split);
    expect(refusal).not.toContain(`alias-${SECRET.slice(0, 5)}`);
    const collision = exportAliasCollisionWarning('Out', split, secrets);
    expect(collision).toContain(WITHHELD_NAME_DISPLAY);
    expect(collision).not.toContain(SECRET.slice(5));
  });

  it('a SUB-FLOOR secret split by a mark is caught by the detection WHOLE-VALUE arm', () => {
    const secrets = new Map([['ab', EXPR]]);
    const name = `a${ACUTE}b`;
    expect(exportNameSecretExposure(name, new Map(), secrets)).toBeDefined();
    expect(secretSafeKeyDisplay(name, secrets)).toEqual({ kind: 'withheld' });
  });

  it('a mark beside EDGE whitespace does not survive the trim into the whole-value arm', () => {
    const secrets = new Map([['ab', EXPR]]);
    for (const name of [`${ACUTE} ab`, `ab ${ACUTE}`]) {
      expect(exportNameSecretExposure(name, new Map(), secrets)).toBeDefined();
      expect(secretSafeKeyDisplay(name, secrets).kind).not.toBe('safe');
    }
  });

  it('...and a recorded secret whose OWN edge whitespace meets a mark is caught too', () => {
    const secrets = new Map([[' ab', EXPR]]);
    for (const name of [`${ACUTE} ab`, `  ${ACUTE} ab`]) {
      expect(exportNameSecretExposure(name, new Map(), secrets)).toBeDefined();
      expect(secretSafeKeyDisplay(name, secrets).kind).not.toBe('safe');
    }
  });

  it('CANONICAL EQUIVALENCE: a precomposed and a decomposed spelling meet, both ways', () => {
    const precomposed = `p${String.fromCharCode(0x00e4)}ssword-value`;
    const decomposed = `pa${String.fromCharCode(0x0308)}ssword-value`;
    for (const [secret, name] of [
      [precomposed, `x-${decomposed}-y`],
      [decomposed, `x-${precomposed}-y`],
    ] as const) {
      const secrets = new Map([[secret, EXPR]]);
      expect(exportNameSecretExposure(name, new Map(), secrets)).toBeDefined();
      expect(secretSafeKeyDisplay(name, secrets)).toEqual({ kind: 'withheld' });
    }
  });

  it('Hangul recomposes after the marks go, so a syllable is not matched by its jamo prefix', () => {
    const secret = [0xac00, 0xb098, 0xb2e4, 0xb77c].map((c) => String.fromCharCode(c)).join('');
    const name = `${[0xac00, 0xb098, 0xb2e4, 0xb791].map((c) => String.fromCharCode(c)).join('')}-export`;
    const secrets = new Map([[secret, EXPR]]);
    expect(exportNameSecretExposure(name, new Map(), secrets)).toBeUndefined();
    expect(secretSafeKeyDisplay(name, secrets)).toEqual({ kind: 'safe', text: name });
    expect(exportNameSecretExposure(`${secret}-export`, new Map(), secrets)).toBeDefined();
  });

  it('the stated COST, other direction: an unmarked secret refuses a name adding a mark', () => {
    const secrets = new Map([['cafe', EXPR]]);
    expect(exportNameSecretExposure(`cafe${ACUTE}-api`, new Map(), secrets)).toBeDefined();
    expect(
      exportNameSecretExposure(`caf${String.fromCharCode(0x00e9)}-api`, new Map(), secrets)
    ).toBeDefined();
  });

  it('the middle detection haystack: a secret whose own edge whitespace survives only untrimmed', () => {
    const secrets = new Map([[' abc', EXPR]]);
    const name = ` ${ACUTE}abc`;
    expect(exportNameSecretExposure(name, new Map(), secrets)).toBeDefined();
    expect(secretSafeKeyDisplay(name, secrets)).toEqual({ kind: 'withheld' });
  });

  it('a FORCE-MASK value split by a mark is withheld, not printed, even absent from the corpus', () => {
    const force = new Map([['hunter2pass', EXPR]]);
    const key = `hunter${String.fromCharCode(0x09bc)}2pass`;
    expect(secretSafeKeyDisplay(key, new Map(), force)).toEqual({ kind: 'withheld' });
    const warning = secretBearingExportNameWarning(key, 'unrelated-export-name', force);
    expect(warning).toContain(`Output ${WITHHELD_NAME_DISPLAY} has an Export.Name`);
    expect(warning).not.toContain('2pass');
    expect(secretSafeKeyDisplay(`hunter2pass-${key}`, new Map(), force)).toEqual({
      kind: 'withheld',
    });
    expect(secretSafeKeyDisplay('ApiEndpoint', new Map(), force)).toEqual({
      kind: 'safe',
      text: 'ApiEndpoint',
    });
  });

  it('a SPACING combining mark (Mc) is NOT stripped: the class is \\p{Mn}, not \\p{M}', () => {
    const aa = String.fromCharCode(0x093e);
    expect(/\p{Mc}/u.test(aa)).toBe(true);
    const secrets = new Map([[SECRET, EXPR]]);
    const key = `alias-${SECRET.slice(0, 5)}${aa}${SECRET.slice(5)}-suffix`;
    expect(exportNameSecretExposure(key, new Map(), secrets)).toBeUndefined();
    expect(secretSafeKeyDisplay(key, secrets)).toEqual({ kind: 'safe', text: key });
  });

  it('ENUMERATED: superset of the old verdict, additions only in the mark class, printed text clean in both spaces', () => {
    const alphabet = ['a', 'b', 'c', 'd', '\u0301', '\u200b', ' ', '-', '\u00e1'];
    const names: string[] = [''];
    let frontier = [''];
    for (let len = 1; len <= 5; len++) {
      const next: string[] = [];
      for (const prefix of frontier) for (const ch of alphabet) next.push(prefix + ch);
      for (const name of next) names.push(name);
      frontier = next;
    }
    const secretCases = [
      'abcd',
      'ab',
      'a\u0301bcd',
      'abc\u0301d',
      ' abc',
      'a\u200bbcd',
      'ab\u0301',
      'a\u0301\u0301\u0301',
      // Only the printed-space arm catches this: the invisible keeps the raw arm from seeing it.
      'a\u200b\u0301\u0301\u0301',
    ];
    const narrowed: string[] = [];
    const outsideClass: string[] = [];
    const leakedOld: string[] = [];
    const leakedNew: string[] = [];
    let added = 0;
    for (const plaintext of secretCases) {
      const secrets = new Map([[plaintext, EXPR]]);
      for (const name of names) {
        const before = preChangeVerdict(name, secrets).has(plaintext);
        const after = shippedVerdict(name, secrets).has(plaintext);
        if (before && !after) narrowed.push(JSON.stringify([name, plaintext]));
        if (after && !before) {
          added++;
          if (!MN.test(name.normalize('NFD')) && !MN.test(plaintext.normalize('NFD'))) {
            outsideClass.push(JSON.stringify([name, plaintext]));
          }
        }
        const shown = secretSafeKeyDisplay(name, secrets);
        if (shown.kind === 'withheld') continue;
        if (preChangeVerdict(shown.text, secrets).size > 0) {
          leakedOld.push(JSON.stringify([name, plaintext, shown.text]));
        }
        if (shippedVerdict(shown.text, secrets).size > 0) {
          leakedNew.push(JSON.stringify([name, plaintext, shown.text]));
        }
      }
    }
    expect(names.length).toBe(66_430);
    expect(added).toBeGreaterThanOrEqual(100);
    expect(narrowed).toEqual([]);
    expect(outsideClass).toEqual([]);
    expect(leakedOld).toEqual([]);
    expect(leakedNew).toEqual([]);
    // ~600k inputs in-process: can exceed the 5 s default on a loaded host.
  }, 60_000);
});
