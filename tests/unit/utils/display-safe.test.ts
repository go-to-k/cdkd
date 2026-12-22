import { describe, expect, it } from 'vite-plus/test';
import {
  AWS_MESSAGE_MAX_CODE_POINTS,
  cutMarker,
  displayAwsMessage,
  displayIdent,
  displaySafe,
  IDENT_MAX_CODE_POINTS,
  SAFE_MSG_ALTERED_CHAR,
  safeMsg,
  STACK_REF_MAX_CODE_POINTS,
  truncateCodePoints,
  UNRENDERABLE,
} from '../../../src/utils/display-safe.js';

describe('displaySafe — denylist mode (owner / operation, may be non-ASCII)', () => {
  it('strips the classes a C0 + DEL denylist misses', () => {
    const cases: Array<[string, string]> = [
      ['\u0000', 'NUL'],
      ['\r', 'CR'],
      ['\u001b', 'ESC'],
      ['\u007f', 'DEL'],
      ['\u0085', 'NEL'],
      ['\u009b', 'CSI (C1)'],
      ['\u2028', 'LINE SEPARATOR'],
      ['\u2029', 'PARAGRAPH SEPARATOR'],
      ['\u202e', 'RLO (Trojan Source)'],
      ['\u2066', 'LRI'],
      ['\u2069', 'PDI'],
    ];
    for (const [ch, label] of cases) {
      expect(displaySafe(`a${ch}b`), `not stripped: ${label}`).not.toContain(ch);
    }
  });

  it('keeps ordinary non-ASCII, which an owner may legitimately carry', () => {
    expect(displaySafe('José@häst:42')).toBe('José@häst:42');
  });

  it('absorbs a non-string value instead of throwing', () => {
    expect(displaySafe(12345)).toBe('12345');
    expect(displaySafe({ a: 1 })).toBe('[object Object]');
  });

  it('renders an ABSENT value as EMPTY, not as the word', () => {
    expect(displaySafe(undefined)).toBe('');
    expect(displaySafe(null)).toBe('');
  });

  it('returns EMPTY for a value with nothing renderable left', () => {
    expect(displaySafe('\u0000\u0001\u001b')).toBe('');
    expect(displaySafe('   ')).toBe('');
  });
});

describe('displaySafe — asciiOnly mode (stack name / region, known charset)', () => {
  it('is a positive allowlist, so the invisible formatters do not survive', () => {
    for (const ch of ['\u200b', '\u200d', '\ufeff', '\u200e', '\u200f', '\u061c']) {
      expect(displaySafe(`a${ch}b`, { asciiOnly: true })).toBe('a b');
    }
  });

  it('leaves printable ASCII exactly as it was', () => {
    expect(displaySafe('Parent~Child', { asciiOnly: true })).toBe('Parent~Child');
    expect(displaySafe('us-east-1', { asciiOnly: true })).toBe('us-east-1');
  });

  it('is DIFFERENT from the denylist mode — a caller must pick deliberately', () => {
    const zwsp = 'a\u200bb';
    expect(displaySafe(zwsp)).toBe(zwsp);
    expect(displaySafe(zwsp, { asciiOnly: true })).toBe('a b');
  });
});

describe('displaySafe — a value whose String conversion THROWS (issue #2947)', () => {
  it('renders an object with a non-callable toString instead of throwing', () => {
    const value = JSON.parse('{"toString": null}') as unknown;
    expect(() => String(value)).toThrow(TypeError);
    expect(displaySafe(value)).toBe('[object Object]');
  });

  it('renders an array holding one through its own tag', () => {
    const value = JSON.parse('[{"toString": null}]') as unknown;
    expect(() => String(value)).toThrow(TypeError);
    expect(displaySafe(value)).toBe('[object Array]');
  });

  it('sanitizes the FALLBACK tag too, rather than returning it straight', () => {
    const value = { toString: null, [Symbol.toStringTag]: 'Ta\u0007g' } as unknown;
    expect(() => String(value)).toThrow(TypeError);
    expect(Object.prototype.toString.call(value)).toBe('[object Ta\u0007g]');

    expect(displaySafe(value)).toBe('[object Ta g]');
  });

  it('leaves every value String already handled exactly as it was', () => {
    for (const value of [42, true, 'plain', {}, [1, 2]]) {
      expect(displaySafe(value)).toBe(String(value));
    }
  });
});

describe('truncateCodePoints (issue #2947)', () => {
  it('never splits a surrogate pair at the cut', () => {
    const text = 'abcdefghijk\u{1F600}rest';
    expect(/[\uD800-\uDBFF]$/.test(text.slice(0, 12))).toBe(true);

    const cut = truncateCodePoints(text, 12);

    expect(cut).toEqual({ text: 'abcdefghijk\u{1F600}', truncated: true });
    expect(/[\uD800-\uDBFF]$/.test(cut.text)).toBe(false);
  });

  it('counts an astral character as ONE, so 12 code points in 13 units is not cut', () => {
    const text = 'abcdefghijk\u{1F600}';
    expect(text.length).toBe(13);
    expect(truncateCodePoints(text, 12)).toEqual({ text, truncated: false });
  });

  it('reports no truncation for a value exactly the window long', () => {
    expect(truncateCodePoints('abc', 3)).toEqual({ text: 'abc', truncated: false });
  });
});

describe('displayIdent (issues #3064 / #3092)', () => {
  it('is the identity on every legitimate identifier shape', () => {
    for (const v of [
      'MyBucketF68F3FF0',
      'AWS::S3::Bucket',
      'AWS::CloudFormation::Stack::MODULE',
      'Custom::my-thing_v2@x',
      'CREATE',
      'CdkdBasicExample',
      'CdkdParent~ChildStack',
      'us-east-1',
      '20260914T101010123Z-abcd',
      'cdkd/CdkdBasicExample/us-east-1',
      'arn:aws:iam::123456789012:role/cdkd-deploy+role,x=y',
    ]) {
      expect(displayIdent(v)).toBe(v);
    }
  });

  it('quotes a value that could plant the surrounding line\'s own annotation', () => {
    const spoof = 'X (AWS::RDS::DBInstance) -- already reverted';
    expect(displayIdent(spoof)).toBe(`"${spoof}"`);
    expect(displayIdent('X" (AWS::RDS::DBInstance) "Y')).toBe('"X\\" (AWS::RDS::DBInstance) \\"Y"');
    expect(displayIdent('Vic\u200btim')).toBe('"Vic tim"');
  });

  it('cuts a value past the identifier cap and says how much it withheld', () => {
    const atCap = 'A'.repeat(IDENT_MAX_CODE_POINTS);
    expect(displayIdent(atCap)).toBe(atCap);
    const over = 'A'.repeat(IDENT_MAX_CODE_POINTS + 45);
    expect(displayIdent(over)).toBe(`${atCap} [cut: 45 more characters withheld, tail sha256:ac752ced452069c55c7567a0717b8761]`);
    expect(displayIdent(`${atCap}\u200b`)).toBe(`"${atCap}"`);
  });

  it('renders nothing-left and absent values as the placeholder, unquoted', () => {
    expect(displayIdent('\u200b')).toBe(UNRENDERABLE);
    expect(displayIdent('')).toBe(UNRENDERABLE);
    expect(displayIdent(undefined)).toBe(UNRENDERABLE);
    expect(displayIdent(null)).toBe(UNRENDERABLE);
  });

  it('is never the identity on a value it changed', () => {
    for (const v of ['Vic\u200btim', 'X (Y)', 'A'.repeat(IDENT_MAX_CODE_POINTS + 1), '\u200b', ' X ']) {
      expect(displayIdent(v)).not.toBe(v);
    }
  });
});

describe('displayIdent quotes whenever sanitization was NOT the identity (issue #3164)', () => {
  const PADDED: Array<[string, string]> = [
    ['trailing space', 'ProdStack '],
    ['leading space', ' ProdStack'],
    ['tab', '\tProdStack'],
    ['NUL', 'ProdStack\u0000'],
    ['ESC', '\u001bProdStack'],
    ['zero-width joiner', 'ProdStack\u200b'],
  ];

  for (const [label, value] of PADDED) {
    it(`quotes a value padded with ${label}`, () => {
      const out = displayIdent(value);
      expect(out).not.toBe('ProdStack');
      expect(out.startsWith('"')).toBe(true);
    });
  }

  it('leaves a value sanitization did NOT touch bare', () => {
    for (const v of ['ProdStack', 'my-stack-1', 'Parent~Child', 'AWS::S3::Bucket', 'us-east-1']) {
      expect(displayIdent(v)).toBe(v);
    }
  });

  it('does NOT quote a bare comma -- a recorded residual, not an oversight', () => {
    expect(displayIdent('ProdStack,')).toBe('ProdStack,');
  });
});

describe('displayIdent maxCodePoints option (issue #3164)', () => {
  it('defaults to IDENT_MAX_CODE_POINTS when no option is given', () => {
    const over = 'A'.repeat(IDENT_MAX_CODE_POINTS + 3);
    expect(displayIdent(over)).toBe(
      `${'A'.repeat(IDENT_MAX_CODE_POINTS)} [cut: 3 more characters withheld, tail sha256:cb1ad2119d8fafb69566510ee712661f]`
    );
  });

  it('WIDENS the cut when a caller passes a larger cap', () => {
    const long = 'A'.repeat(IDENT_MAX_CODE_POINTS + 3);
    expect(displayIdent(long, { maxCodePoints: STACK_REF_MAX_CODE_POINTS })).toBe(long);
  });

  it('NARROWS the cut when a caller passes a smaller cap', () => {
    expect(displayIdent('ABCDEFGH', { maxCodePoints: 3 })).toBe(
      'ABC [cut: 5 more characters withheld, tail sha256:b0114036cd9b98ee5bfe692b6beeb9fe]'
    );
  });

  it('refuses a cap that would make the cut meaningless', () => {
    expect(displayIdent('ABCDEFGH', { maxCodePoints: -5 })).toBe(
      'A [cut: 7 more characters withheld, tail sha256:1766c972e1b52e28af81dfd043f44219]'
    );
    expect(displayIdent('ABCDEFGH', { maxCodePoints: 0 })).toBe(
      'A [cut: 7 more characters withheld, tail sha256:1766c972e1b52e28af81dfd043f44219]'
    );
  });

  it('floors a fractional cap', () => {
    // Use a cap between 0 and 1: a value like 3.9 passes even without `Math.floor`, since `slice`
    // already truncates.
    expect(displayIdent('ABCDEFGH', { maxCodePoints: 0.5 })).toBe(
      'A [cut: 7 more characters withheld, tail sha256:1766c972e1b52e28af81dfd043f44219]'
    );
    expect(displayIdent('ABCDEFGH', { maxCodePoints: 3.9 })).toBe(
      'ABC [cut: 5 more characters withheld, tail sha256:b0114036cd9b98ee5bfe692b6beeb9fe]'
    );
  });

  it('falls back to the default for a non-finite cap', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const over = 'A'.repeat(IDENT_MAX_CODE_POINTS + 3);
      expect(displayIdent(over, { maxCodePoints: bad })).toBe(
        `${'A'.repeat(IDENT_MAX_CODE_POINTS)} [cut: 3 more characters withheld, tail sha256:cb1ad2119d8fafb69566510ee712661f]`
      );
    }
  });

  it('QUOTES and CUTS together -- the only rule-2 x rule-3 combination', () => {
    // Assert the exact string: prefix/substring checks also pass if the whole value is quoted
    // without being cut.
    const spoof = 'X (us-east-1) '.repeat(30);
    expect(spoof).toHaveLength(420);
    // 399 withheld of 419, not 420: the count is of the sanitized text, whose trailing space is
    // trimmed.
    expect(displayIdent(spoof, { maxCodePoints: 20 })).toBe(
      '"X (us-east-1) X (us-" [cut: 399 more characters withheld, tail sha256:630cb481296e5a1e306045ab50eee812]'
    );
  });

  it('bounds the QUOTED payload, not just the unquoted one', () => {
    const out = displayIdent('Y (z) '.repeat(200), { maxCodePoints: 12 });
    const inner = out.slice(0, out.indexOf('" [cut:') + 1);
    expect(JSON.parse(inner)).toHaveLength(12);
  });
});

describe('displayIdent listMember option (go-to-k/cdkd#3179)', () => {
  it('quotes a list member carrying a bare comma', () => {
    expect(displayIdent('ProdStack,', { listMember: true })).toBe('"ProdStack,"');
    expect(displayIdent('us-east-1,eu-west-1', { listMember: true })).toBe(
      '"us-east-1,eu-west-1"'
    );
  });

  it('leaves the same value bare without the option, so a role ARN keeps its identity', () => {
    expect(displayIdent('ProdStack,')).toBe('ProdStack,');
    expect(displayIdent('arn:aws:iam::123456789012:role/cdkd-deploy+role,x=y')).toBe(
      'arn:aws:iam::123456789012:role/cdkd-deploy+role,x=y'
    );
  });

  it('renders every comma-free legitimate list member byte-identically', () => {
    for (const v of ['ProdStack', 'Parent~Child', 'us-east-1', 'us-gov-west-1', 'cn-northwest-1']) {
      expect(displayIdent(v, { listMember: true })).toBe(v);
    }
  });

  it('keeps the cap and the cut marker outside the quotes', () => {
    expect(displayIdent(`${'a'.repeat(5)},${'b'.repeat(5)}`, { maxCodePoints: 7, listMember: true })).toBe(
      '"aaaaa,b" [cut: 4 more characters withheld, tail sha256:81cc5b17018674b401b42f35ba07bb79]'
    );
  });
});

describe('displayIdent cannot be switched off by a hostile toString (issue #3164)', () => {
  it('reads the value ONCE, so a value that changes between reads cannot go bare', () => {
    let n = 0;
    const flipFlop = {
      toString: () => (n++ === 0 ? 'ProdStack ' : 'ProdStack'),
    };
    const out = displayIdent(flipFlop);
    expect(out).not.toBe('ProdStack');
    expect(n).toBe(1);
  });

  it('renders a throwing toString through the fallback, quoted', () => {
    const boom = {
      toString: () => {
        throw new Error('boom');
      },
    };
    expect(displayIdent(boom)).toBe('"[object Object]"');
  });

  it('renders a throwing Symbol.toStringTag as the sentinel, not as absent', () => {
    const doubleBoom = {
      toString: null,
      get [Symbol.toStringTag]() {
        throw new Error('boom from the tag');
      },
    };
    expect(displayIdent(doubleBoom)).toBe(`"${UNRENDERABLE}"`);
    expect(displaySafe(doubleBoom)).toBe(UNRENDERABLE);
    expect(displaySafe(doubleBoom)).not.toBe('');
  });

  it('renders a throwing Proxy trap as the sentinel, not as absent', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('trap');
        },
      }
    );
    expect(displayIdent(hostile)).toBe(`"${UNRENDERABLE}"`);
    expect(displaySafe(hostile)).toBe(UNRENDERABLE);
    expect(displaySafe(hostile)).not.toBe('');
  });
});

describe('SAFE_MSG_ALTERED_CHAR is exactly the set of characters safeMsg changes in a value (issue #3949)', () => {
  it('matches a BMP code unit if and only if safeMsg does not print it as itself', () => {
    const mismatches: string[] = [];
    for (let code = 0; code <= 0xffff; code++) {
      const ch = String.fromCharCode(code);
      if (SAFE_MSG_ALTERED_CHAR.test(ch) !== (safeMsg`${ch}` !== ch)) {
        mismatches.push(code.toString(16));
      }
    }
    expect(mismatches).toEqual([]);
  });
});

describe('the cut marker names the withheld tail (go-to-k/cdkd#4002)', () => {
  it('spells the bare marker without a tail, and appends a 128-bit digest with one', () => {
    expect(cutMarker(3)).toBe('[cut: 3 more characters withheld]');
    // Keep the digest a literal computed outside this code (`printf xyz | shasum -a 256`).
    expect(cutMarker(3, 'xyz')).toBe(
      '[cut: 3 more characters withheld, tail sha256:3608bca1e44ea6c4d268eb6db0226026]'
    );
  });

  it('renders two cut values sharing the kept prefix AND the length apart', () => {
    const prefix = 'P'.repeat(IDENT_MAX_CODE_POINTS);
    const a = displayIdent(`${prefix}${'a'.repeat(20)}`);
    const b = displayIdent(`${prefix}${'a'.repeat(19)}b`);
    expect(a.startsWith(`${prefix} [cut: 20 more characters withheld, tail sha256:`)).toBe(true);
    expect(b.startsWith(`${prefix} [cut: 20 more characters withheld, tail sha256:`)).toBe(true);
    expect(a).not.toBe(b);
    const stackPrefix = 'S'.repeat(STACK_REF_MAX_CODE_POINTS);
    const opts = { maxCodePoints: STACK_REF_MAX_CODE_POINTS };
    expect(displayIdent(`${stackPrefix}xy`, opts)).not.toBe(displayIdent(`${stackPrefix}yx`, opts));
  });

  it('digests only the WITHHELD tail, so it shows nothing of the value and is stable', () => {
    const tail = 'T'.repeat(30);
    const one = displayIdent(`${'a'.repeat(IDENT_MAX_CODE_POINTS)}${tail}`);
    const two = displayIdent(`${'b'.repeat(IDENT_MAX_CODE_POINTS)}${tail}`);
    expect(one.slice(one.indexOf(' [cut: '))).toBe(two.slice(two.indexOf(' [cut: ')));
    expect(one.slice(one.indexOf(' [cut: '))).toBe(` ${cutMarker(30, tail)}`);
    expect(one).not.toContain(tail);
  });

  it('keeps a value forged to END in a cut marker from rendering as itself', () => {
    const prefix = 'a'.repeat(IDENT_MAX_CODE_POINTS);
    const tail = ` ${cutMarker(70, 'x'.repeat(70))}`;
    const forged = `${prefix}${tail}`;
    expect(displayIdent(forged)).not.toBe(forged);
    expect(displayIdent(forged)).toBe(`${prefix} ${cutMarker(tail.length, tail)}`);
  });

  it('gives free-form AWS text the bare marker, with no digest', () => {
    const message = `${'m'.repeat(AWS_MESSAGE_MAX_CODE_POINTS)}${'s'.repeat(10)}`;
    expect(displayAwsMessage(message)).toBe(
      `${'m'.repeat(AWS_MESSAGE_MAX_CODE_POINTS)} [cut: 10 more characters withheld]`
    );
  });
});
