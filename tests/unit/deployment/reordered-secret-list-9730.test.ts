import { describe, it, expect } from 'vite-plus/test';
import {
  isMaskedBaselineRecaptureCandidate,
  recaptureMaskedBaseline,
  warnAdopted,
} from '../../../src/deployment/masked-baseline-recapture.js';
import { scrubResourceRecord } from '../../../src/deployment/secret-redaction.js';
import { withUnheldSecretsReplaced } from '../../../src/deployment/secret-redaction/redact-state/unheld-secrets.js';
import { redactForState } from '../../../src/deployment/secret-redaction/context.js';
import {
  leavesInOrderOf,
  maskOffTemplateEchoes,
  withOffTemplateEchoesMasked,
} from '../../../src/deployment/secret-redaction/off-template-echo.js';

const REF = '{{resolve:secretsmanager:s:SecretString:token}}';
const MASK = '***';

type Bag = Record<string, unknown>;

const header = (value: string): Bag => ({
  Field: 'http-header',
  HttpHeaderConfig: { HttpHeaderName: 'x-origin-verify', Values: [value] },
});
const path = (value: string): Bag => ({ Field: 'path-pattern', PathPatternConfig: { Values: [value] } });
const readPath = (value: string): Bag => ({ ...path(value), Values: [value] });
const readHeader = (value: string): Bag => ({ ...header(value), Values: [] });

/** What a deploy saves for a record it captures with no plaintext in hand. */
function saved(properties: Bag, readback: Bag): Bag {
  const record = {
    physicalId: 'id',
    resourceType: 'AWS::ElasticLoadBalancingV2::ListenerRule',
    properties,
    observedProperties: readback,
  };
  const scrubbed = scrubResourceRecord(record as never, new Map(), undefined, undefined, {
    observed: 'same-generation',
  });
  return withOffTemplateEchoesMasked(scrubbed as never, { properties, readback }) as unknown as Bag;
}

describe('a secret in a list AWS returns in another order (go-to-k/cdkd#9730)', () => {
  for (const secret of ['a-long-secret-of-25-chars', 'x7q']) {
    for (const order of ['as declared', 'reversed']) {
      it(`${secret.length} characters, ${order}`, () => {
        const list = [readPath('/orders*'), readHeader(secret)];
        const read = order === 'reversed' ? [...list].reverse() : list;
        const out = saved({ Conditions: [path('/orders*'), header(REF)] }, { Conditions: read });
        const want = [readPath('/orders*'), readHeader(REF)];
        expect(out['observedProperties']).toEqual({
          Conditions: order === 'reversed' ? want.reverse() : want,
        });
        expect(out['observedMaskedLeaves']).toBeUndefined();
      });
    }
  }

  it('masks what an item does not declare: it can be a secret from before a rotation', () => {
    const list = [
      { ...readPath('/orders*'), Old: 'old-secret-value', In: { Deep: ['old-secret-value'] } },
      { ...readHeader('a-long-secret-of-25-chars'), Prev: 'old-secret-value' },
    ];
    const want = [
      { ...readPath('/orders*'), Old: MASK, In: { Deep: [MASK] } },
      { ...readHeader(REF), Prev: MASK },
    ];
    const declared = { Conditions: [path('/orders*'), header(REF)] };
    for (const flip of [(items: unknown[]) => items, (items: unknown[]) => [...items].reverse()]) {
      expect(saved(declared, { Conditions: flip(list) })['observedProperties']).toEqual({
        Conditions: flip(want),
      });
    }
  });
});

const REF_2 = '{{resolve:secretsmanager:s:SecretString:other}}';
const SECRET = 'a-long-secret-of-25-chars';
const rule = { Conditions: [path('/orders*'), header(REF)] };

const heal = (
  previous: Bag,
  readback: Bag,
  properties: Bag = rule,
  pairs: [string, string][] = [[SECRET, REF]],
  record: Bag = {}
): Bag | undefined =>
  recaptureMaskedBaseline({ previous, readback, properties, secrets: new Map(pairs), record });

describe('a baseline that already holds the masks (go-to-k/cdkd#9730)', () => {
  const maskedPath = { ...path('/orders*'), Values: [MASK] };
  const want = { Conditions: [readPath('/orders*'), readHeader(REF)] };
  const shapes: Record<string, unknown[]> = {
    'the secret masked': [readPath('/orders*'), readHeader(MASK)],
    'public text masked too': [maskedPath, readHeader(MASK)],
    'an element masked whole': [MASK, readHeader(MASK)],
  };
  for (const [name, conditions] of Object.entries(shapes)) {
    for (const secret of [SECRET, 'x7q']) {
      it(`${name}, ${secret.length} characters, in either order`, () => {
        const live = [readPath('/orders*'), readHeader(secret)];
        const pairs: [string, string][] = [[secret, REF]];
        expect(heal({ Conditions: conditions }, { Conditions: live }, rule, pairs)).toEqual(want);
        expect(
          heal(
            { Conditions: [...conditions].reverse() },
            { Conditions: [...live].reverse() },
            rule,
            pairs
          )
        ).toEqual({ Conditions: [...want.Conditions].reverse() });
      });
    }
  }

  it('keeps the masks while a declared text or a secret differs in AWS', () => {
    const old = { Conditions: [readHeader(MASK), MASK] };
    expect(heal(old, { Conditions: [readHeader(SECRET), readPath('/admin*')] })).toEqual({
      Conditions: [readHeader(REF), MASK],
    });
    const rotated = { Conditions: [readHeader('old-secret-value'), readPath('/orders*')] };
    expect(heal(old, rotated)).toBeUndefined();
    const named = { L: [{ Name: 'a', V: REF, T: 'declared' }] };
    expect(
      heal({ L: [{ Name: 'a', V: REF, T: MASK }] }, { L: [{ Name: 'a', V: SECRET, T: 'edited' }] }, named)
    ).toBeUndefined();
  });

  const origins = { Origins: [{ Id: 'a' }, { Id: 'b', Headers: [{ HeaderName: 'k', V: REF }] }] };
  const liveOrigins = (secret: string, protocol: string): Bag => ({
    Origins: [
      { Id: 'b', Protocols: [protocol], Headers: [{ HeaderName: 'k', V: secret }] },
      { Id: 'a', Protocols: ['TLSv1.2'] },
    ],
  });
  const maskedOrigins = {
    Origins: [
      { Id: 'b', Protocols: [MASK], Headers: [{ HeaderName: 'k', V: MASK }] },
      { Id: 'a', Protocols: [MASK] },
    ],
  };

  it('keeps the mask on a text only AWS spells: it can be a secret from before a rotation', () => {
    const want = structuredClone(maskedOrigins) as typeof maskedOrigins;
    want.Origins[0]!.Headers![0]!.V = REF;
    for (const text of ['SSLv3', 'old-secret-value']) {
      expect(heal(maskedOrigins, liveOrigins(SECRET, text), origins)).toEqual(want);
    }
    const properties = { Conf: { Password: REF, Label: 'l' } };
    for (const old of ['old-secret-value', 4711, ['old-secret-value'], { In: 'old-secret-value' }]) {
      const out = heal(
        { Conf: { Password: MASK, Label: 'l', Previous: MASK } },
        { Conf: { Password: SECRET, Label: 'l', Previous: old } },
        properties
      );
      expect(out).toMatchObject({ Conf: { Password: REF, Label: 'l' } });
      expect(JSON.stringify(out)).not.toMatch(/old-secret-value|4711/);
    }
  });

  it('takes no undeclared text once a secret has rotated', () => {
    const out = heal(maskedOrigins, liveOrigins('old-secret-value', 'old-secret-value'), origins);
    expect(JSON.stringify(out ?? {})).not.toContain('old-secret-value');
    expect(JSON.stringify(out ?? {})).not.toContain('TLSv1.2');
  });

  it('takes no undeclared text that shows the secret, whatever its length', () => {
    for (const secret of [SECRET, 'x7q', 'q"\\']) {
      const copy = `p/${JSON.stringify(secret).slice(1, -1)}/s`;
      const out = heal(maskedOrigins, liveOrigins(secret, copy), origins, [[secret, REF]]);
      expect(JSON.stringify(out)).not.toContain(JSON.stringify(copy).slice(1, -1));
    }
  });

  const warnedAbout = (healed: Bag | undefined): string[] => {
    const lines: string[] = [];
    warnAdopted({ warn: (line: string) => void lines.push(line) }, 'Rule', healed!);
    return lines;
  };

  it('warns where it takes what only AWS spells, an empty value included', () => {
    const emptied = heal(maskedOrigins, liveOrigins(SECRET, ''), origins);
    const taken = liveOrigins(REF, '') as { Origins: Bag[] };
    taken.Origins[1]!['Protocols'] = [MASK];
    expect(emptied).toEqual(taken);
    expect(warnedAbout(emptied)).toEqual([expect.stringContaining('Origins')]);
    const only = heal({ Conditions: shapes['the secret masked'] } as Bag, {
      Conditions: [readPath('/orders*'), readHeader(SECRET)],
    });
    expect(warnedAbout(only)).toEqual([]);
  });

  const named = { L: [{ Name: 'a', V: REF, T: 'x', U: ['x', 'y'] }] };
  const namedLive = (own: Bag): Bag => ({ L: [{ Name: 'a', V: SECRET, ...own }] });

  it('keeps the mask where AWS emptied what the template declares', () => {
    const old = { L: [{ Name: 'a', V: REF, T: MASK, U: MASK }] };
    expect(heal(old, namedLive({ T: '', U: [] }), named)).toBeUndefined();
    expect(heal(old, namedLive({ T: 'x', U: ['x', 'y'] }), named)).toEqual({
      L: [{ Name: 'a', V: REF, T: 'x', U: ['x', 'y'] }],
    });
  });

  it('warns where AWS no longer returns what the template declares', () => {
    expect(warnedAbout(heal({ L: [MASK] }, namedLive({ U: ['x', 'y'] }), named))).toHaveLength(1);
  });

  it('takes true or false, never a number, and a key only where it shows no secret', () => {
    const masked = { L: [{ Name: 'a', V: REF, T: 'x', U: ['x', 'y'], P: MASK }] };
    const live = (own: unknown): Bag => namedLive({ T: 'x', U: ['x', 'y'], P: own });
    expect(heal(masked, live(false), named)).toEqual({
      L: [{ ...masked.L[0], P: false }],
    });
    expect(heal(masked, live(5432), named)).toBeUndefined();
    const record = { observedMaskedLeaves: [['L', 0, 'P']] };
    const port = { L: [{ Name: '443', V: REF }] };
    expect(
      heal({ L: [{ Name: '443', V: REF, P: MASK }] }, { L: [{ Name: '443', V: SECRET, P: 443 }] }, port, undefined, record)
    ).toBeUndefined();
    expect(heal(masked, live(false), named, undefined, record)).toBeUndefined();
    expect(heal(masked, live(false), named, [['rotated-secret-value', REF]])).toBeUndefined();
    expect(heal(masked, live(false), named, [[SECRET, REF], ['false', REF_2]])).toBeUndefined();
    expect(heal(masked, live('{"a":1}'), named)).toBeUndefined();
    expect(heal({ L: [{ ...masked.L[0], P: 'p', T: MASK }] }, live('p'), named)).toEqual({
      L: [{ ...masked.L[0], P: 'p' }],
    });
    expect(
      heal(
        { L: [{ ...masked.L[0], P: 'p', T: MASK }] },
        namedLive({ T: { K: 'v' }, U: ['x', 'y'], P: 'p' }),
        named
      )
    ).toBeUndefined();
    expect(
      heal({ DefinitionString: MASK, S: MASK }, { DefinitionString: { A: 'text' }, S: SECRET }, { S: REF })
    ).toEqual({ DefinitionString: MASK, S: REF });
    expect(heal(masked, live({ [`k-${SECRET}`]: 'v' }), named)).toBeUndefined();
    expect(heal({ L: [MASK, MASK] }, { L: [{ [SECRET]: 'v' }, { K: 1 }] }, {
      L: [{ T: 'a', V: REF }, { T: 'b' }],
    })).toBeUndefined();
  });

  it('shows no key of an item it cannot match, and no empty value beside a rotated secret', () => {
    const properties = { L: [{ T: 'a', V: REF }, { T: 'b' }] };
    const unmatched = { L: [{ [`k-${SECRET}`]: SECRET }, { T: 'b' }] };
    expect(JSON.stringify(heal({ L: [MASK, { T: 'b' }] }, unmatched, properties) ?? {})).not.toContain(
      SECRET
    );
    const held = { L: [{ T: 'b', D: MASK }, { T: 'a', V: MASK }] };
    const live = (secret: string): Bag => ({ L: [{ T: 'b', D: '' }, { T: 'a', V: secret }] });
    expect(heal(held, live('old-secret-value'), properties)).toBeUndefined();
    expect(
      heal(held, live(SECRET), properties, undefined, { noEchoLeaves: [['L', 0, 'D']] })
    ).toEqual({ L: [{ T: 'b', D: MASK }, { T: 'a', V: REF }] });
    expect(heal({ DefinitionString: MASK, S: REF }, { DefinitionString: [], S: SECRET }, { S: REF })).toBeUndefined();
  });

  it('puts back a spelled text beside a rotated secret, without a warning', () => {
    const old = { Conditions: [{ ...path('/orders*'), Values: [MASK] }, readHeader(MASK)] };
    const healed = heal(old, { Conditions: [readPath('/orders*'), readHeader('old-secret-value')] });
    expect(healed).toEqual({ Conditions: [readPath('/orders*'), readHeader(MASK)] });
    expect(warnedAbout(healed)).toEqual([]);
  });

  it('heals after an outside edit that a deploy saw is undone', () => {
    const start = { Conditions: [MASK, readHeader(MASK)] };
    const edited = [
      { Field: 'http-header', HttpHeaderConfig: { HttpHeaderName: 'q', Values: ['v'] }, Values: [] },
      readHeader(SECRET),
    ];
    const during = heal(start, { Conditions: edited }) ?? start;
    const live = { Conditions: [readPath('/orders*'), readHeader(SECRET)] };
    expect(heal(during, live)).toEqual(want);
  });

  it('is read again only while a mask can be one of a declared reference', () => {
    const candidate = (own: Bag, leaf: (string | number)[]): boolean =>
      isMaskedBaselineRecaptureCandidate({
        physicalId: 'id',
        resourceType: 'T',
        properties: { L: [{ Name: 'a', V: REF }] },
        observedProperties: { L: [{ Name: 'a', V: REF, ...own }] },
        observedMaskedLeaves: [leaf],
      } as never);
    expect(candidate({ Echo: MASK }, ['L', 0, 'Echo'])).toBe(false);
    expect(candidate({ V: MASK }, ['L', 0, 'V'])).toBe(true);
  });

  it('heals what the next save of a read without secrets leaves masked', () => {
    const live = { Conditions: [readHeader(SECRET), readPath('/orders*')] };
    const first = saved(rule, live)['observedProperties'] as Bag;
    const stored = withUnheldSecretsReplaced(first, rule, new Map(), {
      earlier: { properties: rule },
    });
    expect(stored).toEqual({ Conditions: [readHeader(REF), MASK] });
    expect(heal(stored, live)).toEqual({ Conditions: [readHeader(REF), readPath('/orders*')] });
  });

  it('takes no undeclared text of a property where state names a secret', () => {
    for (const record of [
      { observedMaskedLeaves: [['Origins', 1, 'Protocols', 0]] },
      { derivedSecretLeaves: [['Origins', 0, 'Protocols', 0]] },
      { noEchoLeaves: [['Origins', 0, 'Protocols', 0]] },
    ]) {
      const out = heal(maskedOrigins, liveOrigins(SECRET, 'left-behind'), origins, undefined, record);
      expect(JSON.stringify(out)).toContain(REF);
      expect(JSON.stringify(out)).not.toContain('left-behind');
    }
  });
});

/** What `cdkd state refresh-observed` saves. */
function refreshed(readback: Bag, snapshot: Bag | undefined, maskedLeaves?: unknown): Bag {
  const bag = redactForState(readback, {
    provenance: 'state-baseline',
    secrets: new Map(),
    source: rule,
    resourceType: undefined,
  });
  const { bag: out, leaves, kept, filled } = maskOffTemplateEchoes({
    bag,
    readback,
    properties: rule,
    previous: leavesInOrderOf(bag, {
      properties: rule,
      observedProperties: snapshot,
      observedMaskedLeaves: maskedLeaves,
    }),
    moved: { snapshot, neverRead: [], maskedLeaves },
  });
  return { out, leaves, kept, filled };
}

describe('state refresh-observed (go-to-k/cdkd#9730)', () => {
  const stale = [{ ...path('/orders*'), Values: [MASK] }, readHeader(MASK)];
  for (const [name, snapshot] of Object.entries({
    'no snapshot': undefined,
    'a masked snapshot': { Conditions: stale },
    'a snapshot in another order': { Conditions: [...stale].reverse() },
    'an element masked whole': { Conditions: [readHeader(MASK), MASK] },
    'a good snapshot': { Conditions: [readPath('/orders*'), readHeader(REF)] },
  })) {
    for (const secret of [SECRET, 'x7q']) {
      it(`${name}, ${secret.length} characters`, () => {
        for (const reversed of [false, true]) {
          const inOrder = (list: Bag[]): Bag => ({
            Conditions: reversed ? [...list].reverse() : list,
          });
          expect(
            refreshed(inOrder([readPath('/orders*'), readHeader(secret)]), snapshot)
          ).toEqual({
            out: inOrder([readPath('/orders*'), readHeader(REF)]),
            leaves: [],
            kept: [],
            filled: [],
          });
        }
      });
    }
  }
});

/**
 * Every shape a secret takes in a list, times every order AWS may return, times what AWS adds. No
 * plaintext may reach the baseline, and an unambiguous list may hold no mask.
 */
describe('the class: a list without a Name or a Key, captured with no plaintext in hand', () => {
  const values: Record<string, { declared: unknown; live: (secret: string) => unknown }> = {
    'whole text': { declared: REF, live: (s) => s },
    'part of a text': { declared: `/hook/${REF}`, live: (s) => `/hook/${s}` },
    'a list of one': { declared: [REF], live: (s) => [s] },
    'a nested object': { declared: { In: REF, N: 1 }, live: (s) => ({ In: s, N: 1 }) },
    'an inner list': {
      declared: [
        { H: 'k', V: REF },
        { H: 'e', V: 'prod' },
      ],
      live: (s) => [
        { H: 'e', V: 'prod' },
        { H: 'k', V: s },
      ],
    },
  };
  const permutations = (n: number): number[][] =>
    n === 1
      ? [[0]]
      : permutations(n - 1).flatMap((rest) =>
          Array.from({ length: n }, (_, at) => [...rest.slice(0, at), n - 1, ...rest.slice(at)])
        );
  for (const [shape, { declared, live }] of Object.entries(values)) {
    for (const idKey of ['Field', 'Id', 'Priority']) {
      const idOf = (i: number): unknown => (idKey === 'Priority' ? i + 1 : `item-${i}`);
      const properties = {
        L: [0, 1, 2].map((i) => ({ [idKey]: idOf(i), V: i === 1 ? declared : `public-${i}` })),
      };
      for (const secret of [SECRET, 'x7q']) {
        it(`${shape}, told apart by ${idKey}, ${secret.length} characters`, () => {
          for (const order of permutations(3)) {
            for (const added of [{}, { Default: 'aws-default' }]) {
              const itemsOf = (own: unknown, extra: Bag = added): Bag[] =>
                order.map((i) => ({
                  [idKey]: idOf(i),
                  V: i === 1 ? own : `public-${i}`,
                  ...extra,
                }));
              const out = saved(properties, { L: itemsOf(live(secret)) });
              // A number alone is no evidence of which item is which.
              const isTold = idKey !== 'Priority' || shape === 'an inner list';
              const kept = 'Default' in added ? { Default: MASK } : {};
              if (isTold) expect(out['observedProperties']).toEqual({ L: itemsOf(live(REF), kept) });
              else expect(JSON.stringify(out['observedProperties'])).not.toContain('resolve:');
              expect(JSON.stringify(out)).not.toContain(secret);

              const copied = itemsOf(live(secret)).map((item) => ({ ...item, Echo: [live(secret)] }));
              expect(JSON.stringify(saved(properties, { L: copied }))).not.toContain(secret);
            }
          }
        });
      }
    }
  }

  it('masks a copy of a short secret beside a long one, and an escaped copy', () => {
    const short = saved(
      { L: [path(`/p/${REF}*`), header(REF_2)] },
      { L: [readHeader(SECRET), readPath('/p/x7q*')] }
    );
    expect(JSON.stringify(short)).not.toContain('x7q');
    const quoted = 'pw"with\\quote-long-1234567';
    const escapedCopy = saved(rule, {
      Conditions: [
        { ...readHeader(quoted), Esc: JSON.stringify({ a: quoted }) },
        readPath('/orders*'),
      ],
    });
    expect(JSON.stringify(escapedCopy)).not.toContain('quote-long');
  });

  it('masks an escaped copy of a short secret in a sibling', () => {
    const quoted = 'q"\\';
    const out = saved(rule, {
      Conditions: [
        readHeader(quoted),
        { ...readPath('/orders*'), Esc: JSON.stringify({ a: quoted }) },
      ],
    });
    const [, sibling] = (out['observedProperties'] as Bag)['Conditions'] as Bag[];
    expect(sibling!['Esc']).toBe(MASK);
  });

  it('masks a copy wherever the list, the secret or the copy is nested', () => {
    const inner = [{ H: 'k', V: REF }, { H: 'e' }];
    const liveInner = [{ H: 'e' }, { H: 'k', V: 'x7q' }];
    const cases: [Bag, Bag][] = [
      [
        { L: [{ T: 'a', V: `/a-long-path-prefix/${REF}` }, { T: 'b' }] },
        { L: [{ T: 'b', E: 'pin x7q' }, { T: 'a', V: '/a-long-path-prefix/x7q' }] },
      ],
      [
        { L: [{ T: 'a', I: inner }, { T: 'b' }] },
        { L: [{ T: 'b', E: 'pin x7q' }, { T: 'a', I: liveInner }] },
      ],
      [
        { N: [{ Name: 'n', L: [{ T: 'a', V: REF }, { T: 'b' }] }] },
        { N: [{ Name: 'n', L: [{ T: 'b', E: 'pin x7q' }, { T: 'a', V: 'x7q' }] }] },
      ],
      [
        { L: [{ T: 'a', V: REF }, { T: 'b', I: [{ H: 'k', P: 'x7q' }, { H: 'e' }] }] },
        {
          L: [
            { T: 'b', I: [{ H: 'e', E: 'x7q' }, { H: 'k', P: 'x7q' }] },
            { T: 'a', V: 'x7q' },
          ],
        },
      ],
    ];
    for (const [properties, live] of cases) {
      const text = JSON.stringify(saved(properties, live)['observedProperties']);
      expect(text).toContain(REF);
      expect(text).not.toMatch(/"E":"[^*]/);
    }
  });

  it('masks items that differ only in the order of an inner list', () => {
    const properties = { L: [{ V: ['p', REF] }, { V: [REF_2, 'p'] }] };
    const out = saved(properties, {
      L: [{ V: ['first-secret', 'p'] }, { V: ['p', 'other-secret'] }],
    });
    expect(JSON.stringify(out['observedProperties'])).not.toMatch(/resolve|secret/);
  });

  it('masks a list with an item more, or with a mask in its declaration', () => {
    const live = [readHeader(SECRET), readPath('/orders*')];
    for (const [declared, read] of [
      [[path('/orders*'), header(REF)], [...live, readPath('/more*')]],
      [[path(MASK), header(REF)], live],
    ]) {
      const out = saved({ Conditions: declared }, { Conditions: read });
      expect(JSON.stringify(out['observedProperties'])).not.toContain(SECRET);
      expect(JSON.stringify(out['observedProperties'])).not.toContain(REF);
    }
  });

  it('masks a list where one text holds two secrets', () => {
    const out = saved(
      { L: [{ T: 'a' }, { T: 'b', Auth: `${REF}:${REF_2}` }] },
      {
        L: [
          { T: 'b', Auth: 'user-secret-aaaa:pass-secret-bbbb', User: 'user-secret-aaaa' },
          { T: 'a', Pw: 'pass-secret-bbbb' },
        ],
      }
    );
    expect(JSON.stringify(out)).not.toMatch(/user-secret|pass-secret/);
  });

  it('pairs a deeply nested reordered list in time', () => {
    const nested = (depth: number, value: string, reversed: boolean): unknown => {
      if (depth === 0) return value;
      const list = [
        { T: 'a', L: nested(depth - 1, value, reversed) },
        { T: 'b', L: nested(depth - 1, 'public', reversed) },
      ];
      return reversed ? list.reverse() : list;
    };
    const out = saved({ L: nested(6, REF, false) }, { L: nested(6, SECRET, true) });
    expect(out['observedProperties']).toEqual({ L: nested(6, REF, true) });
  });

  it('records, tests and heals a long reordered list without testing every pair', () => {
    const size = 1500;
    const listOf = (each: (i: number) => Bag): Bag => ({ L: Array.from({ length: size }, (_, i) => each(i)) });
    const item = (i: number, value: string): Bag => ({ In: { Id: `i${i}`, N: null }, V: [value] });
    const properties = listOf((i) => item(i, REF));
    const live = (value: string): Bag => listOf((i) => ({ ...item(size - 1 - i, value), Extra: false }));
    const masked = live(MASK);
    const start = performance.now();
    expect(saved(properties, live(SECRET))['observedProperties']).toEqual(live(REF));
    expect(
      isMaskedBaselineRecaptureCandidate({
        physicalId: 'id',
        resourceType: 'T',
        properties,
        observedProperties: masked,
        observedMaskedLeaves: Array.from({ length: size }, (_, i) => ['L', i, 'V', 0]),
      } as never)
    ).toBe(true);
    expect(heal(masked, live(SECRET), properties)).toEqual(live(REF));
    expect(performance.now() - start).toBeLessThan(3_000);
  });

  it('masks both secrets where nothing tells their elements apart', () => {
    const properties = {
      L: [
        { T: 'a', V: REF },
        { T: 'a', V: REF_2 },
      ],
    };
    const out = saved(properties, {
      L: [
        { T: 'a', V: 'first-secret' },
        { T: 'a', V: 'other-secret' },
      ],
    });
    expect(out['observedProperties']).toEqual({
      L: [
        { T: 'a', V: MASK },
        { T: 'a', V: MASK },
      ],
    });
  });

  it('masks a secret that moved to an element that declares none', () => {
    const out = saved(
      { L: [{ T: 'a' }, { T: 'b', C: { V: REF } }] },
      {
        L: [
          { T: 'b', C: { V: 'filler-value' } },
          { T: 'a', C: { V: SECRET } },
        ],
      }
    );
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });
});
