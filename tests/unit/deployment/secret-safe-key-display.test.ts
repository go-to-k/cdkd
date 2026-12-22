import { describe, it, expect } from 'vite-plus/test';
import {
  exportNameSecretExposure,
  secretBearing,
  secretBearingExportNameWarning,
  secretSafeKeyDisplay,
  WITHHELD_NAME_DISPLAY,
  displayTextOrWithheld,
  type SecretSafeKeyDisplay,
} from '../../../src/deployment/outputs-export-alias.js';
import { SECRET_MASK, type RecordedSecretValues } from '../../../src/deployment/secret-redaction.js';

const SECRET = 'super-secret-plaintext-value';
const EXPR = '{{resolve:secretsmanager:my-secret:SecretString:password::}}';

function secrets(...pairs: Array<[string, string]>): RecordedSecretValues {
  return new Map(pairs.length > 0 ? pairs : [[SECRET, EXPR]]);
}

describe('secretSafeKeyDisplay', () => {
  it('SAFE: a key carrying no recorded secret is returned control-stripped', () => {
    expect(secretSafeKeyDisplay('MyStack:DbEndpoint', secrets())).toEqual({
      kind: 'safe',
      text: 'MyStack:DbEndpoint',
    });
  });

  it('SAFE: strips control bytes, which a template-controlled name can carry', () => {
    const shown = secretSafeKeyDisplay('alias\u001b[31m-red', secrets());
    expect(shown.kind).toBe('safe');
    expect(shown.kind === 'safe' && shown.text).not.toContain('\u001b');
  });

  it('SAFE: strips U+2028 / U+2029, which stripControlChars does NOT (issue #2667 review)', () => {
    const shown = secretSafeKeyDisplay('alias\u2028injected', secrets());
    expect(shown.kind).toBe('safe');
    expect(shown.kind === 'safe' && shown.text).not.toContain('\u2028');
    expect(secretSafeKeyDisplay('alias\u2029injected', secrets())).not.toMatchObject({
      text: expect.stringContaining('\u2029'),
    });
  });

  it('MASKED: the masked arm strips them too, not just the safe arm', () => {
    const shown = secretSafeKeyDisplay(`alias\u2028${SECRET}`, secrets());
    expect(shown.kind).toBe('masked');
    expect(shown.kind === 'masked' && shown.text).not.toContain('\u2028');
    expect(JSON.stringify(shown)).not.toContain(SECRET);
  });

  it('SAFE: strips the bidi MARKS too, which displaySafe alone does NOT', () => {
    const lrm = secretSafeKeyDisplay('alias\u200einjected', secrets());
    expect(lrm.kind).toBe('safe');
    expect(lrm.kind === 'safe' && lrm.text).toBe('aliasinjected');
    const rlm = secretSafeKeyDisplay('alias\u200finjected', secrets());
    expect(rlm.kind === 'safe' && rlm.text).toBe('aliasinjected');
  });

  it('SAFE: a key carrying BOTH classes at once loses both', () => {
    const shown = secretSafeKeyDisplay('a\u200eb\u2028c', secrets());
    expect(shown.kind).toBe('safe');
    const text = shown.kind === 'safe' ? shown.text : '';
    expect(text).not.toContain('\u200e');
    expect(text).not.toContain('\u2028');
  });

  it('MASKED: a key EMBEDDING a secret is masked, and the plaintext is gone', () => {
    const shown = secretSafeKeyDisplay(`alias-${SECRET}-suffix`, secrets());
    expect(shown.kind).toBe('masked');
    expect(shown.kind === 'masked' && shown.text).toBe(`alias-${SECRET_MASK}-suffix`);
    expect(JSON.stringify(shown)).not.toContain(SECRET);
  });

  it('MASKED: a key that IS the secret, whole', () => {
    const shown = secretSafeKeyDisplay(SECRET, secrets());
    expect(shown.kind).toBe('masked');
    expect(JSON.stringify(shown)).not.toContain(SECRET);
  });

  it('MASKED: a sub-floor secret still matches as the WHOLE key', () => {
    const shown = secretSafeKeyDisplay('abc', secrets(['abc', EXPR]));
    expect(shown.kind).toBe('masked');
  });

  it('SAFE: a sub-floor secret EMBEDDED in a longer key is not matched', () => {
    expect(secretSafeKeyDisplay('abc-endpoint', secrets(['abc', EXPR])).kind).toBe('safe');
  });

  describe.each([
    ['U+0007 (C0 control)', '\u0007', 'masked'],
    ['U+001f (C0 upper bound)', '\u001f', 'masked'],
    ['U+007f (DEL)', '\u007f', 'masked'],
    ['U+0085 (C1)', '\u0085', 'masked'],
    ['U+200e (bidi mark LRM)', '\u200e', 'masked'],
    ['U+200f (bidi mark RLM)', '\u200f', 'masked'],
    ['U+202a (bidi embedding)', '\u202a', 'masked'],
    ['U+202e (bidi override)', '\u202e', 'masked'],
    ['U+2066 (bidi isolate)', '\u2066', 'masked'],
    ['U+2069 (isolate terminator)', '\u2069', 'masked'],
    ['U+2028 (line separator)', '\u2028', 'masked'],
    ['U+2029 (para separator)', '\u2029', 'masked'],
    ['U+200b (ZWSP, in NEITHER sanitiser class)', '\u200b', 'masked'],
    ['U+200d (ZWJ, in NEITHER sanitiser class)', '\u200d', 'masked'],
    ['U+feff (BOM, in NEITHER sanitiser class)', '\ufeff', 'masked'],
    ['U+061c (ALM, in NEITHER sanitiser class)', '\u061c', 'masked'],
  ])('a secret split by %s', (_name, splitChar, expectedKind) => {
    it(`is reported ${expectedKind} and never printed`, () => {
      const key = `alias-${SECRET.slice(0, 5)}${splitChar}${SECRET.slice(5)}-suffix`;
      const shown = secretSafeKeyDisplay(key, secrets());
      expect(shown.kind).toBe(expectedKind);
      // Assert the exact text: `not.toContain(SECRET)` would pass a mask that leaks all but one
      // character of it.
      expect(shown).toEqual({ kind: 'masked', text: `alias-${SECRET_MASK}-suffix` });
    });
  });

  it('SAFE: a key carrying the WIDENED class but no secret is printed, not withheld', () => {
    for (const invisible of ['\u200b', '\u200c', '\u200d', '\ufeff', '\u061c']) {
      const shown = secretSafeKeyDisplay(`alias${invisible}injected`, secrets());
      expect(shown.kind).toBe('safe');
      expect(shown.kind === 'safe' && shown.text).toBe('aliasinjected');
    }
  });

  it('a secret split by a character in NEITHER sanitiser class is masked, not merely stripped', () => {
    const key = `alias-${SECRET.slice(0, 5)}\u200b${SECRET.slice(5)}-suffix`;
    const shown = secretSafeKeyDisplay(key, secrets());
    expect(shown.kind).toBe('masked');
    const text = shown.kind === 'masked' ? shown.text : '';
    // eslint-disable-next-line no-misleading-character-class
    expect(text.replace(/[\u061c\u200b-\u200f\ufeff]/g, '')).not.toContain(SECRET);
  });

  it('WITHHELD: the same secret twice, one occurrence split, is never partly printed', () => {
    const key = `a-${SECRET}-b-${SECRET.slice(0, 10)}\u2028${SECRET.slice(10)}-c`;
    const shown = secretSafeKeyDisplay(key, secrets());
    expect(shown.kind).toBe('masked');
    const text = shown.kind === 'masked' ? shown.text : '';
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('super-secr et');
    expect(text).toBe(`a-${SECRET_MASK}-b-${SECRET_MASK}-c`);
  });

  it('a sub-floor secret the CALLER knows was substituted is still masked', () => {
    const sub = new Map([['abc', EXPR]]);
    const shown = secretSafeKeyDisplay('x-abc-y', new Map(), sub);
    expect(shown.kind).toBe('masked');
    expect(shown.kind === 'masked' && shown.text).toBe(`x-${SECRET_MASK}-y`);
    expect(secretSafeKeyDisplay('x-abc-y', sub).kind).toBe('safe');
  });

  it('a RECORDED PLAINTEXT that itself carries a stripped character is masked, not withheld', () => {
    const secretWithCtl = 'secret-value\u0007with-ctl';
    const secrets = new Map([[secretWithCtl, EXPR]]);
    const shown = secretSafeKeyDisplay(`alias-${secretWithCtl}-suffix`, secrets);
    expect(shown).toEqual({ kind: 'masked', text: `alias-${SECRET_MASK}-suffix` });
    expect(JSON.stringify(shown)).not.toContain(secretWithCtl);
    expect(JSON.stringify(shown)).not.toContain('secret-valuewith-ctl');
  });

  it('a needle whose canonical form is EMPTY matches nothing', () => {
    const allInvisible = '\u200b\u200e\u202e';
    const shown = secretSafeKeyDisplay('OrdinaryKey', new Map([[allInvisible, EXPR]]));
    expect(shown).toEqual({ kind: 'safe', text: 'OrdinaryKey' });
  });

  it('a contiguous secret fires the SANITISED arm, not the fallback', () => {
    const secrets = new Map([[SECRET, EXPR]]);
    const shown = secretSafeKeyDisplay(`alias-${SECRET}-suffix`, secrets);
    expect(shown.kind).toBe('masked');
    expect(JSON.stringify(shown)).not.toContain(SECRET);
  });

  it('WITHHELD: a secret whose masking leaves the text unchanged yields no text', () => {
    const shown = secretSafeKeyDisplay(SECRET_MASK, secrets([SECRET_MASK, EXPR]));
    expect(shown).toEqual({ kind: 'withheld' });
    expect(Object.hasOwn(shown, 'text')).toBe(false);
  });

  it('longest-first, so a secret containing another is masked whole', () => {
    const outer = 'abcdef-secret';
    const inner = 'abcdef';
    const shown = secretSafeKeyDisplay(outer, secrets([inner, EXPR], [outer, EXPR]));
    expect(shown.kind).toBe('masked');
    expect(shown.kind === 'masked' && shown.text).toBe(SECRET_MASK);
  });

  it('the fail-closed re-test fires ON ITS OWN, with the omit-if-unchanged rule removed', () => {
    const corpus = new Map([
      ['secret', EXPR],
      [`1${SECRET_MASK}b`, EXPR],
    ]);
    const shown = secretSafeKeyDisplay('a1secretb', corpus);
    expect(shown).toEqual({ kind: 'withheld' });
  });

  it('the omit-if-unchanged rule fires ON ITS OWN, with nothing left to re-detect', () => {
    const shown = secretSafeKeyDisplay(SECRET_MASK, secrets([SECRET_MASK, EXPR]));
    expect(shown).toEqual({ kind: 'withheld' });
  });

  it('a force-mask needle ABSENT from the text leaves the name SAFE, not withheld', () => {
    const shown = secretSafeKeyDisplay('ApiEndpointOutput', new Map(), secrets());
    expect(shown).toEqual({ kind: 'safe', text: 'ApiEndpointOutput' });
  });

  it('an EMPTY canonical needle reaching the FORCE-MASK path cannot shred the name', () => {
    const allInvisible = new Map([['\u200b\u200e\u202e', EXPR]]);
    const shown = secretSafeKeyDisplay('OrdinaryKey', new Map(), allInvisible);
    expect(shown).toEqual({ kind: 'safe', text: 'OrdinaryKey' });
  });

  it('two OVERLAPPING secrets are masked as one span, leaving neither tail (#4986)', () => {
    const secrets = new Map([
      ['us-east-1pw12', EXPR],
      ['pw12-str4ddle-4973', EXPR],
    ]);
    const shown = secretSafeKeyDisplay('Out-us-east-1pw12-str4ddle-4973-X', secrets);
    expect(shown).toEqual({ kind: 'masked', text: `Out-${SECRET_MASK}-X` });
  });

  it('a needle whose EDGE whitespace is part of the secret still matches mid-key', () => {
    const shown = secretSafeKeyDisplay('x-ab  -y', new Map([['ab  ', EXPR]]));
    expect(shown).toEqual({ kind: 'masked', text: `x-${SECRET_MASK}-y` });
  });

  it('a needle canonicalised BELOW the floor keeps its embedded-match arm', () => {
    const secret = 'a\u200eb\u200ec';
    const shown = secretSafeKeyDisplay(`x-${secret}-y`, new Map([[secret, EXPR]]));
    expect(shown).toEqual({ kind: 'masked', text: `x-${SECRET_MASK}-y` });
  });

  it('secretBearing answers for BOTH non-safe kinds, not just masked', () => {
    expect(secretBearing(secretSafeKeyDisplay(`alias-${SECRET}-suffix`, secrets()))).toBe(true);
    expect(secretBearing(secretSafeKeyDisplay(SECRET_MASK, secrets([SECRET_MASK, EXPR])))).toBe(
      true
    );
    expect(secretBearing(secretSafeKeyDisplay('OrdinaryKey', secrets()))).toBe(false);
  });

  it('displayTextOrWithheld renders the placeholder, and it is not name-shaped', () => {
    expect(displayTextOrWithheld({ kind: 'withheld' })).toBe(WITHHELD_NAME_DISPLAY);
    expect(WITHHELD_NAME_DISPLAY).toBe('<name withheld: contains a secret>');
    expect(displayTextOrWithheld({ kind: 'safe', text: 'Plain' })).toBe('Plain');
    expect(displayTextOrWithheld({ kind: 'masked', text: 'a-***-b' })).toBe('a-***-b');
  });

  it('a DEGENERATE needle cannot be smuggled past the floor by padding it', () => {
    const padded = `a\u200b\u200b\u200b`;
    expect(padded.length).toBeGreaterThanOrEqual(4);
    expect(secretSafeKeyDisplay('ApiGatewayEndpoint', new Map([[padded, EXPR]]))).toEqual({
      kind: 'safe',
      text: 'ApiGatewayEndpoint',
    });
  });

  it('the RAW arm still fires for a needle canonicalisation shortens below the floor', () => {
    const secret = 'a\u200eb\u200ec';
    const shown = secretSafeKeyDisplay(`x-${secret}-y`, new Map([[secret, EXPR]]));
    expect(shown.kind).not.toBe('safe');
    expect(JSON.stringify(shown)).not.toContain('abc');
  });

  it('an all-invisible needle never reaches the MASK, whatever its recorded length', () => {
    const allInvisible = '\u200b\u200c\u200d\ufeff';
    expect(allInvisible.length).toBeGreaterThanOrEqual(4);
    expect(secretSafeKeyDisplay('OrdinaryKey', new Map(), new Map([[allInvisible, EXPR]]))).toEqual(
      { kind: 'safe', text: 'OrdinaryKey' }
    );
    expect(secretSafeKeyDisplay('OrdinaryKey', new Map([[allInvisible, EXPR]]))).toEqual({
      kind: 'safe',
      text: 'OrdinaryKey',
    });
  });

  it('a SUB-FLOOR secret with edge whitespace, as the WHOLE key, is masked rather than withheld', () => {
    const secret = 'ab ';
    expect(secret.length).toBeLessThan(4);
    const shown = secretSafeKeyDisplay(secret, new Map([[secret, EXPR]]));
    expect(shown).toEqual({ kind: 'masked', text: SECRET_MASK });
  });

  it('the WHOLE-VALUE canonical arm fires on its own, for a sub-floor split secret', () => {
    const secret = 'ab';
    const shown = secretSafeKeyDisplay(`a\u200eb`, new Map([[secret, EXPR]]));
    expect(shown.kind).not.toBe('safe');
  });

  it('the FORCE-MASK needles are canonicalised, or a sub-floor one leaks', () => {
    const substituted = 'a\u200eb';
    const shown = secretSafeKeyDisplay('x-ab-y', new Map(), new Map([[substituted, EXPR]]));
    expect(shown).toEqual({ kind: 'masked', text: `x-${SECRET_MASK}-y` });
  });

  it('the verdict is taken from the RAW key, not from the sanitised text', () => {
    const secret = 'q\u200ew\u200ee';
    const shown = secretSafeKeyDisplay(`k-${secret}-k`, new Map([[secret, EXPR]]));
    expect(shown.kind).not.toBe('safe');
  });

  it('a sub-floor needle the CALLER substituted is masked in the EXPORT NAME', () => {
    const sub = new Map([['ab', EXPR]]);
    const message = secretBearingExportNameWarning('PlainOwner', 'x-ab-y', sub, sub);
    expect(message).toContain(`x-${SECRET_MASK}-y`);
    expect(message).not.toContain('x-ab-y');
  });

  it('...but a sub-floor needle does NOT shred the OUTPUT KEY', () => {
    const sub = new Map([['a', EXPR]]);
    const message = secretBearingExportNameWarning('ApiGatewayEndpoint', 'x-a-y', sub, sub);
    expect(message).toContain('Output ApiGatewayEndpoint has an Export.Name');
  });

  it('a whole-key force-mask needle differing only by an invisible is still masked', () => {
    const sub = new Map([['ab', EXPR]]);
    const message = secretBearingExportNameWarning('a\u200bb', 'x-ab-y', sub, new Map());
    expect(message).toContain(`Output ${SECRET_MASK} has an Export.Name`);
  });

  it('a WHOLE-KEY force-mask needle is still masked, at any length', () => {
    const sub = new Map([['ab', EXPR]]);
    const message = secretBearingExportNameWarning('ab', 'x-ab-y', sub, sub);
    expect(message).toContain(`Output ${SECRET_MASK} has an Export.Name`);
  });

});

describe('secretSafeKeyDisplay: edge whitespace of a recorded secret (#2890)', () => {
  it('the measured case: a leading-space secret at the start of a key is masked', () => {
    const shown = secretSafeKeyDisplay(' abcd-x', new Map([[' a\u200bbcd', EXPR]]));
    expect(shown).toEqual({ kind: 'masked', text: `${SECRET_MASK}-x` });
  });

  it('a trailing-space secret at the end of a key is masked too', () => {
    const shown = secretSafeKeyDisplay('x-abcd\u3000', new Map([['ab\u200bcd\u3000', EXPR]]));
    expect(shown).toEqual({ kind: 'masked', text: `x-${SECRET_MASK}` });
  });

  it('a verdict the RAW arm reaches is now masked in place, not withheld', () => {
    const shown = secretSafeKeyDisplay('x-abcd\u3000', new Map([['abcd\u3000', EXPR]]));
    expect(shown).toEqual({ kind: 'masked', text: `x-${SECRET_MASK}` });
  });

  it('MASK HALF: the same secret at the edge AND mid-key is masked at both', () => {
    const shown = secretSafeKeyDisplay(' abcd-x abcd', new Map([[' abcd', EXPR]]));
    expect(shown).toEqual({ kind: 'masked', text: `${SECRET_MASK}-x${SECRET_MASK}` });
  });

  it('the post-mask RE-TEST reads the masked UNTRIMMED string, not only the printed one', () => {
    const corpus = new Map([
      ['secret', EXPR],
      [` ${SECRET_MASK}b`, EXPR],
    ]);
    expect(secretSafeKeyDisplay(' secretb', corpus)).toEqual({ kind: 'withheld' });
  });

  it('UNTRIMMED haystack, whole-value arm, on its own', () => {
    const shown = secretSafeKeyDisplay(' a\u200bb', new Map([[' ab', EXPR]]));
    expect(shown).toEqual({ kind: 'masked', text: SECRET_MASK });
  });

  it('TRIMMED haystack, whole-value arm, on its own', () => {
    const shown = secretSafeKeyDisplay(' ab ', new Map([['ab', EXPR]]));
    expect(shown).toEqual({ kind: 'masked', text: SECRET_MASK });
  });

  it('a FORCE-MASK needle with edge whitespace is masked at the key edge', () => {
    const shown = secretSafeKeyDisplay(' ab-x', new Map(), new Map([[' ab', EXPR]]));
    expect(shown).toEqual({ kind: 'masked', text: `${SECRET_MASK}-x` });
  });

  it('the OUTPUT KEY force-mask filter compares against the untrimmed key too', () => {
    const sub = new Map([[' ab', EXPR]]);
    const message = secretBearingExportNameWarning(' a\u200bb', 'x-ab-y', sub, new Map());
    expect(message).toContain(`Output ${SECRET_MASK} has an Export.Name`);
  });

  it('an ABSENT force-mask needle leaves a key with edge whitespace SAFE, not "masked"', () => {
    const shown = secretSafeKeyDisplay(' Key ', new Map(), new Map([['zzzz', EXPR]]));
    expect(shown).toEqual({ kind: 'safe', text: 'Key' });
  });

  it('the OUTPUT KEY filter still reads the TRIMMED key for a whole-value match', () => {
    const sub = new Map([['ab', EXPR]]);
    const message = secretBearingExportNameWarning(' ab ', 'x-ab-y', sub, new Map());
    expect(message).toContain(`Output ${SECRET_MASK} has an Export.Name`);
  });

  it('the deploy REFUSES an export name carrying such a secret', () => {
    const recorded = new Map([[' a\u200bbcd', EXPR]]);
    expect(exportNameSecretExposure(' abcd-x', new Map(), recorded)).toEqual(recorded);
  });

  it('a tab or newline edge was never in the residual: the class DELETES it', () => {
    const shown = secretSafeKeyDisplay('\tabcd-x', new Map([['\tabcd', EXPR]]));
    expect(shown).toEqual({ kind: 'masked', text: `${SECRET_MASK}-x` });
  });

  it('WALK: unchanged outside the edge-whitespace class, and never divergent inside it', () => {
    const INVISIBLES = /[\p{Cc}\p{Cf}\p{Me}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
    const strip = (s: string): string => s.replace(INVISIBLES, '');

    // Reference copy of the older `secretSafeKeyDisplay` behavior for claim (1); do not sync it
    // with production.
    const preFix = (key: string, corpus: RecordedSecretValues): SecretSafeKeyDisplay => {
      const present = (text: string): boolean => {
        const haystack = strip(text).trim();
        return [...corpus.keys()].some((p) => {
          const n = strip(p);
          return (
            haystack === n ||
            (n.length >= 4 && haystack.includes(n)) ||
            text === p ||
            (p.length >= 4 && text.includes(p))
          );
        });
      };
      const shown = strip(key).trim();
      if (!present(key)) return { kind: 'safe', text: shown };
      const needles = [...corpus.keys()].map(strip).filter((n) => n.length > 0);
      let masked = shown;
      for (const n of needles.sort((a, b) => b.length - a.length)) {
        masked = masked.split(n).join(SECRET_MASK);
      }
      if (masked === shown) return { kind: 'withheld' };
      if (present(masked)) return { kind: 'withheld' };
      return { kind: 'masked', text: masked };
    };

    const recordedSecrets = [
      ' abcd',
      'abcd ',
      ' abcd ',
      '\u3000abcd',
      'abcd\u00a0',
      ' a\u200bbcd',
      'abcd',
      'a\u200bbcd',
      'ab  cd',
      ' ab',
      'ab ',
      'ab',
    ];
    const splitOnce = (s: string): string => {
      const i = s.search(/\S/);
      return i < 0 ? s : `${s.slice(0, i + 1)}\u200b${s.slice(i + 1)}`;
    };
    let outside = 0;
    let inside = 0;
    let changed = 0;
    let maskedCount = 0;
    let compatWithheld = 0;
    for (const secret of recordedSecrets) {
      const corpus = new Map([[secret, EXPR]]);
      const needle = strip(secret);
      const edge = needle !== needle.trim();
      for (const body of [secret, splitOnce(secret), secret.trim(), 'zzzz']) {
        for (const prefix of ['', ' ', 'x-', 'x ']) {
          // `-x${secret}` adds a mid-key copy, so masking only the trimmed text leaves an edge
          // copy for claim (3) to catch.
          for (const suffix of ['', ' ', '-y', ' y', `-x${secret}`]) {
            const key = `${prefix}${body}${suffix}`;
            const untrimmed = strip(key);
            const shown = secretSafeKeyDisplay(key, corpus);
            const label = JSON.stringify({ secret, key, shown });
            if (!edge || !untrimmed.includes(needle)) {
              outside++;
              const before = preFix(key, corpus);
              const compat = [key, secret].some((s) => s.normalize('NFKD') !== s.normalize('NFD'));
              if (compat && shown.kind === 'withheld' && before.kind !== 'withheld') {
                compatWithheld++;
              } else {
                expect(shown, label).toEqual(before);
              }
            } else {
              inside++;
              const covered = needle.length >= 4 || untrimmed === needle;
              if (covered) expect(shown.kind, label).not.toBe('safe');
              if (JSON.stringify(shown) !== JSON.stringify(preFix(key, corpus))) changed++;
            }
            if (shown.kind === 'masked') {
              maskedCount++;
              // Re-pad with what trim removed from this key, not the needle's edge: a key without
              // the edge copy may legitimately print it.
              const lead = /^\s*/.exec(untrimmed)?.[0] ?? '';
              const trail = /\s*$/.exec(untrimmed)?.[0] ?? '';
              expect(`${lead}${shown.text}${trail}`.includes(needle), label).toBe(false);
              expect(secretSafeKeyDisplay(shown.text, corpus).kind, label).toBe('safe');
            }
          }
        }
      }
    }
    expect(outside).toBe(532);
    expect(inside).toBe(428);
    expect(changed).toBe(189);
    expect(maskedCount).toBe(524);
    expect(compatWithheld).toBe(16);
  });
});
