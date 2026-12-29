import { describe, it, expect } from 'vite-plus/test';
import { recaptureMaskedBaseline } from '../../../src/deployment/masked-baseline-recapture.js';
import { scrubResourceRecord } from '../../../src/deployment/secret-redaction.js';
import { redactForState } from '../../../src/deployment/secret-redaction/context.js';
import {
  leavesInOrderOf,
  maskOffTemplateEchoes,
  withOffTemplateEchoesMasked,
} from '../../../src/deployment/secret-redaction/off-template-echo.js';

const REF = '{{resolve:secretsmanager:s:SecretString:token}}';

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
});

const MASK = '***';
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

  it('keeps the masks while a declared text differs in AWS', () => {
    expect(
      heal(
        { Conditions: [readHeader(MASK), MASK] },
        { Conditions: [readHeader(SECRET), readPath('/admin*')] }
      )
    ).not.toMatchObject({ Conditions: [{}, { Field: 'path-pattern' }] });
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

  it('takes a default AWS added', () => {
    expect(heal(maskedOrigins, liveOrigins(SECRET, 'SSLv3'), origins)).toEqual(
      liveOrigins(REF, 'SSLv3')
    );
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

  it('takes no undeclared text of a property where state names a secret', () => {
    for (const record of [
      { observedMaskedLeaves: [['Origins', 1, 'Protocols', 0]] },
      { derivedSecretLeaves: [['Origins', 0, 'Protocols', 0]] },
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
              const itemsOf = (own: unknown): Bag[] =>
                order.map((i) => ({
                  [idKey]: idOf(i),
                  V: i === 1 ? own : `public-${i}`,
                  ...added,
                }));
              const out = saved(properties, { L: itemsOf(live(secret)) });
              expect(out['observedProperties']).toEqual({ L: itemsOf(live(REF)) });

              const copied = itemsOf(live(secret)).map((item) => ({ ...item, Echo: [live(secret)] }));
              expect(JSON.stringify(saved(properties, { L: copied }))).not.toContain(secret);
            }
          }
        });
      }
    }
  }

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
