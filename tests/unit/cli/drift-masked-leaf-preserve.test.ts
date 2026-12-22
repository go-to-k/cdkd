import { describe, it, expect } from 'vite-plus/test';
import {
  buildRevertNewProperties,
  collectNarrowedTopLevelKeys,
  collectUnresolvedIntrinsicObjectPaths,
  findRevertUnbaselinedAwsKeys,
  getAtPath,
  preserveLiveValuesAtMaskedLeaves,
  preserveLiveValuesAtUnresolvedTokens as preserveLiveValuesAtUnresolvedTokensWith,
  setAtPath,
} from '../../../src/cli/commands/drift.js';
import {
  SECRET_MASK,
  maskSecretsInText,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';

// Empty survivor set and map: embedded tokens never match, so only the whole-token arm runs.
const preserveLiveValuesAtUnresolvedTokens = (
  send: Record<string, unknown>,
  aws: Record<string, unknown>
): Record<string, unknown> =>
  preserveLiveValuesAtUnresolvedTokensWith(send, aws, new Set<string>(), new Map());

const LIVE = 'live-noecho-plaintext-blocker2';

describe('preserveLiveValuesAtMaskedLeaves (issue #2274)', () => {
  it('REGISTERS the live value it moves, as a mask-only needle', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { Name: '/app/token', Value: SECRET_MASK },
      { Name: '/app/token', Value: LIVE },
      secrets
    );

    expect(properties['Value']).toBe(LIVE);
    expect(unpreservablePaths).toEqual([]);
    expect(secrets.get(LIVE)).toBe(SECRET_MASK);
  });

  it('makes the moved value maskable by the two readers that would have printed it', () => {
    const secrets: RecordedSecretValues = new Map();
    preserveLiveValuesAtMaskedLeaves(
      { Value: SECRET_MASK },
      { Value: LIVE },
      secrets
    );

    expect(redactSecretsForState({ Value: LIVE }, secrets)).toEqual({ Value: SECRET_MASK });
    expect(maskSecretsInText(`ValidationException: ${LIVE} is invalid`, secrets)).not.toContain(
      LIVE
    );
  });

  it('registers a container\'s strings and the keys the record does not spell, and still moves it (#5342)', () => {
    const secrets: RecordedSecretValues = new Map();
    const live = { Nested: 'live-nested-secret', Spelled: 'y' };

    const { properties } = preserveLiveValuesAtMaskedLeaves(
      { Value: SECRET_MASK },
      { Value: live },
      secrets,
      undefined,
      new Set(['Spelled'])
    );

    expect(properties['Value']).toBe(live);
    expect(secrets.get('live-nested-secret')).toBe(SECRET_MASK);
    expect(secrets.get('Nested')).toBe(SECRET_MASK);
    expect(secrets.has('Spelled')).toBe(false);
  });

  it('registers a NUMBER live value by its spelling (#5342)', () => {
    const secrets: RecordedSecretValues = new Map();
    preserveLiveValuesAtMaskedLeaves({ Value: SECRET_MASK }, { Value: 987654 }, secrets);
    expect(secrets.get('987654')).toBe(SECRET_MASK);
  });

  it('descends ARRAYS positionally and preserves the element AWS holds', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { Tags: [{ Key: 'a', Value: 'plain' }, { Key: 'b', Value: SECRET_MASK }] },
      { Tags: [{ Key: 'a', Value: 'plain' }, { Key: 'b', Value: LIVE }] },
      secrets
    );

    expect((properties['Tags'] as Array<Record<string, unknown>>)[1]!['Value']).toBe(LIVE);
    expect(unpreservablePaths).toEqual([]);
    expect(secrets.get(LIVE)).toBe(SECRET_MASK);
  });

  it('reports the path UNPRESERVABLE when UNKEYED arrays differ in LENGTH', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { Args: ['--pw', SECRET_MASK] },
      { Args: ['--pw', LIVE, '--verbose'] },
      secrets
    );

    expect(unpreservablePaths).toEqual(['Args[1]']);
    expect((properties['Args'] as unknown[])[1]).toBe(SECRET_MASK);
    expect(secrets.size).toBe(0);
  });

  it('pairs by IDENTITY when AWS ADDED an element, instead of refusing on LENGTH', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { Tags: [{ Key: 'b', Value: SECRET_MASK }] },
      { Tags: [{ Key: 'a', Value: 'plain' }, { Key: 'b', Value: LIVE }] },
      secrets
    );

    expect(unpreservablePaths).toEqual([]);
    expect((properties['Tags'] as Array<Record<string, unknown>>)[0]!['Value']).toBe(LIVE);
    expect(secrets.get(LIVE)).toBe(SECRET_MASK);
  });

  it('descends NESTED OBJECTS and names the dotted path when AWS has nothing there', () => {
    const secrets: RecordedSecretValues = new Map();

    const { unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { Environment: { Variables: { TOKEN: SECRET_MASK } } },
      { Environment: { Variables: {} } },
      secrets
    );

    expect(unpreservablePaths).toEqual(['Environment.Variables.TOKEN']);
  });

  it('refuses rather than copying by INDEX when AWS reordered and renamed the identity', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      {
        Environment: [
          { Name: 'REGION', Value: 'us-east-1' },
          { Name: SECRET_MASK, Value: SECRET_MASK },
        ],
      },
      {
        Environment: [
          { Name: 'db_pass', Value: 'the-live-password' },
          { Name: 'REGION', Value: 'us-east-1' },
        ],
      },
      secrets
    );

    expect(unpreservablePaths).toEqual(['Environment[1].Name', 'Environment[1].Value']);
    const env = properties['Environment'] as Array<Record<string, unknown>>;
    expect(env[1]!['Value']).toBe(SECRET_MASK);
    expect(env[1]!['Value']).not.toBe('us-east-1');
    expect(secrets.size).toBe(0);
  });

  it('PAIRS BY IDENTITY across a reorder, which index alignment could not', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      {
        Environment: [
          { Name: 'DB_PASS', Value: SECRET_MASK },
          { Name: 'REGION', Value: 'us-east-1' },
        ],
      },
      {
        Environment: [
          { Name: 'REGION', Value: 'us-east-1' },
          { Name: 'DB_PASS', Value: LIVE },
        ],
      },
      secrets
    );

    const env = properties['Environment'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(LIVE);
    expect(unpreservablePaths).toEqual([]);
    expect(secrets.get(LIVE)).toBe(SECRET_MASK);
  });

  it('keeps index alignment for an UNKEYED array whose other positions corroborate', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { Command: ['--pw', SECRET_MASK, '--verbose'] },
      { Command: ['--pw', LIVE, '--verbose'] },
      secrets
    );

    expect((properties['Command'] as unknown[])[1]).toBe(LIVE);
    expect(unpreservablePaths).toEqual([]);
  });

  it('refuses an UNKEYED array whose sibling positions do NOT corroborate', () => {
    const secrets: RecordedSecretValues = new Map();

    const { unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { Command: ['--pw', SECRET_MASK, 'us-east-1'] },
      { Command: ['--pw', LIVE, 'US-EAST-1'] },
      secrets
    );

    expect(unpreservablePaths).toEqual(['Command[1]']);
    expect(secrets.size).toBe(0);
  });

  it('refuses a mask-bearing element whose OWN literals contradict the live one', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      {
        Creds: [
          { Pw: SECRET_MASK, Role: 'reader' },
          { Pw: 'shared', Role: 'shared' },
        ],
      },
      {
        Creds: [
          { Pw: 'ADMIN-PW', Role: 'admin' },
          { Pw: 'shared', Role: 'shared' },
        ],
      },
      secrets
    );

    expect(unpreservablePaths).toEqual(['Creds[0].Pw']);
    const creds = properties['Creds'] as Array<Record<string, unknown>>;
    expect(creds[0]!['Pw']).not.toBe('ADMIN-PW');
    expect(creds[0]!['Pw']).toBe(SECRET_MASK);
    expect(secrets.size).toBe(0);
  });

  it('refuses a VACUOUS corroboration — an element with no non-mask leaf at all', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { Creds: [{ Pw: SECRET_MASK, Token: SECRET_MASK }] },
      { Creds: [{ Pw: 'live-pw', Token: 'live-token' }] },
      secrets
    );

    expect(unpreservablePaths).toEqual(['Creds[0].Pw', 'Creds[0].Token']);
    const creds = properties['Creds'] as Array<Record<string, unknown>>;
    expect(creds[0]!['Pw']).not.toBe('live-pw');
    expect(creds[0]!['Token']).not.toBe('live-token');
    expect(secrets.size).toBe(0);
  });

  it('refuses when TWO elements carry a mask, which the literal frame cannot place', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      {
        Environment: [
          { Name: SECRET_MASK, Value: SECRET_MASK },
          { Name: 'REGION', Value: 'us-east-1' },
          { Name: SECRET_MASK, Value: SECRET_MASK },
        ],
      },
      {
        Environment: [
          { Name: 'api_key', Value: 'live-api-key' },
          { Name: 'REGION', Value: 'us-east-1' },
          { Name: 'db_pass', Value: 'live-db-pass' },
        ],
      },
      secrets
    );

    expect(unpreservablePaths).toEqual([
      'Environment[0].Name',
      'Environment[0].Value',
      'Environment[2].Name',
      'Environment[2].Value',
    ]);
    const env = properties['Environment'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).not.toBe('live-api-key');
    expect(env[2]!['Value']).not.toBe('live-db-pass');
    expect(secrets.size).toBe(0);
  });

  it('refuses the measured credential SWAP: two masks against a reordered live list', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      {
        Creds: [
          { Pw: SECRET_MASK, Role: 'reader' },
          { Pw: SECRET_MASK, Role: 'admin' },
        ],
      },
      {
        Creds: [
          { Pw: 'ADMIN-PW', Role: 'admin' },
          { Pw: 'READER-PW', Role: 'reader' },
        ],
      },
      secrets
    );

    expect(unpreservablePaths).toEqual(['Creds[0].Pw', 'Creds[1].Pw']);
    const creds = properties['Creds'] as Array<Record<string, unknown>>;
    expect(creds[0]!['Pw']).toBe(SECRET_MASK);
    expect(creds[1]!['Pw']).toBe(SECRET_MASK);
    expect(JSON.stringify(properties)).not.toContain('ADMIN-PW');
    expect(JSON.stringify(properties)).not.toContain('READER-PW');
    expect(secrets.size).toBe(0);
  });

  it('still preserves when the masked element carries its OWN corroborating literal', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      {
        Creds: [
          { Sel: 'primary', Pw: SECRET_MASK },
          { Sel: 'replica', Pw: 'plain' },
        ],
      },
      {
        Creds: [
          { Sel: 'primary', Pw: LIVE },
          { Sel: 'replica', Pw: 'plain' },
        ],
      },
      secrets
    );

    expect(unpreservablePaths).toEqual([]);
    expect((properties['Creds'] as Array<Record<string, unknown>>)[0]!['Pw']).toBe(LIVE);
    expect(secrets.get(LIVE)).toBe(SECRET_MASK);
  });

  it('returns the input bag BY IDENTITY when it holds no mask', () => {
    const secrets: RecordedSecretValues = new Map();
    const send = { Name: '/app/token', Value: 'ordinary' };

    const result = preserveLiveValuesAtMaskedLeaves(send, { Value: 'changed' }, secrets);

    expect(result.properties).toBe(send);
    expect(secrets.size).toBe(0);
  });
});

// `notaservice` tokens are never resolved, so they survive to the token pass.
const TOK_A = '{{resolve:notaservice:/cdkd/round4/a}}';
const TOK_B = '{{resolve:notaservice:/cdkd/round4/b}}';
const TOK_C = '{{resolve:notaservice:/cdkd/round4/c}}';

/** Must match runRevert: token pass first, then mask pass corroborated against the PRE-token bag. */
function runBothPasses(
  overlaid: Record<string, unknown>,
  aws: Record<string, unknown>,
  secrets: RecordedSecretValues
): { properties: Record<string, unknown>; unpreservablePaths: string[] } {
  const tokenPreserved = preserveLiveValuesAtUnresolvedTokens(overlaid, aws);
  return preserveLiveValuesAtMaskedLeaves(tokenPreserved, aws, secrets, overlaid);
}

describe('corroboration must be GENUINE, not manufactured by the token pass (#2884 round 4)', () => {
  it('refuses the token-only frame whose corroboration the token pass fabricated (reordered live)', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = runBothPasses(
      { I: [{ Tok: TOK_A, Pw: SECRET_MASK }, { Tok: TOK_B, Pw: TOK_C }] },
      { I: [{ Tok: 'resolved-b', Pw: 'reader-pw' }, { Tok: 'resolved-a', Pw: 'admin-pw' }] },
      secrets
    );

    expect(unpreservablePaths).toEqual(['I[0].Pw']);
    const items = properties['I'] as Array<Record<string, unknown>>;
    expect(items[0]!['Pw']).toBe(SECRET_MASK);
    expect(items[0]!['Pw']).not.toBe('reader-pw');
    expect(items[0]!['Pw']).not.toBe('admin-pw');
    expect(secrets.size).toBe(0);
  });

  it('refuses the same shape when live arrived in the SAME order — a stated cost', () => {
    const secrets: RecordedSecretValues = new Map();

    const { unpreservablePaths } = runBothPasses(
      { I: [{ Tok: TOK_A, Pw: SECRET_MASK }, { Tok: TOK_B, Pw: TOK_C }] },
      { I: [{ Tok: 'resolved-a', Pw: 'admin-pw' }, { Tok: 'resolved-b', Pw: 'reader-pw' }] },
      secrets
    );

    expect(unpreservablePaths).toEqual(['I[0].Pw']);
    expect(secrets.size).toBe(0);
  });

  it('refuses an unkeyed array whose frame mixes a genuine literal with a token — a stated cost', () => {
    const secrets: RecordedSecretValues = new Map();

    const { unpreservablePaths } = runBothPasses(
      { I: [{ A: 'x', Pw: SECRET_MASK }, { A: 'y', Pw: TOK_A }] },
      { I: [{ A: 'x', Pw: 'live-0' }, { A: 'y', Pw: 'resolved-a' }] },
      secrets
    );

    expect(unpreservablePaths).toEqual(['I[0].Pw']);
    expect(secrets.size).toBe(0);
  });

  it('still preserves a mask whose array is token-free, with a token elsewhere in the bag', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = runBothPasses(
      { Command: ['--pw', SECRET_MASK, '--verbose'], Url: TOK_A },
      { Command: ['--pw', LIVE, '--verbose'], Url: 'live-url' },
      secrets
    );

    expect(unpreservablePaths).toEqual([]);
    expect((properties['Command'] as unknown[])[1]).toBe(LIVE);
    expect(properties['Url']).toBe('live-url');
    expect(secrets.get(LIVE)).toBe(SECRET_MASK);
  });

  it('still pairs by a GENUINE identity field across a reorder, token leaves notwithstanding', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = runBothPasses(
      {
        Env: [
          { Name: 'DB', Value: SECRET_MASK },
          { Name: 'REGION', Value: TOK_A },
        ],
      },
      {
        Env: [
          { Name: 'REGION', Value: 'resolved-region' },
          { Name: 'DB', Value: LIVE },
        ],
      },
      secrets
    );

    expect(unpreservablePaths).toEqual([]);
    const env = properties['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(LIVE);
    expect(secrets.get(LIVE)).toBe(SECRET_MASK);
  });

  it('refuses identity pairing LAUNDERED through the token pass — an identity field that was itself a token', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = runBothPasses(
      {
        Env: [
          { Name: TOK_A, Value: SECRET_MASK },
          { Name: TOK_B, Value: 'v' },
        ],
      },
      {
        Env: [
          { Name: 'nb', Value: 'vb' },
          { Name: 'na', Value: 'va' },
        ],
      },
      secrets
    );

    expect(unpreservablePaths).toEqual(['Env[0].Value']);
    const env = properties['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(SECRET_MASK);
    expect(env[0]!['Value']).not.toBe('vb');
    expect(secrets.size).toBe(0);
  });
});

describe('nested arrays (#2884 coverage)', () => {
  it('preserves through a nested array whose every level corroborates', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { M: [['--pw', SECRET_MASK], ['c', 'd']] },
      { M: [['--pw', LIVE], ['c', 'd']] },
      secrets
    );

    expect(unpreservablePaths).toEqual([]);
    expect((properties['M'] as unknown[][])[0]![1]).toBe(LIVE);
    expect(secrets.get(LIVE)).toBe(SECRET_MASK);
  });

  it('refuses TWO mask-carrying elements at one level, even with the masks in different inner arrays', () => {
    const secrets: RecordedSecretValues = new Map();

    const { unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { M: [['a', SECRET_MASK], ['b', SECRET_MASK]] },
      { M: [['a', 'live-0'], ['b', 'live-1']] },
      secrets
    );

    expect(unpreservablePaths).toEqual(['M[0][1]', 'M[1][1]']);
    expect(secrets.size).toBe(0);
  });

  it('refuses the single-element scalar-mask array — the smallest zero-corroboration shape', () => {
    const secrets: RecordedSecretValues = new Map();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { Args: [SECRET_MASK] },
      { Args: ['live-arg'] },
      secrets
    );

    expect(unpreservablePaths).toEqual(['Args[0]']);
    expect((properties['Args'] as unknown[])[0]).toBe(SECRET_MASK);
    expect(secrets.size).toBe(0);
  });
});

describe('a non-plain object corroborates NOTHING (#2869 corroboration twin)', () => {
  it('refuses when a Date anchor differs, instead of letting a sibling leaf vouch alone', () => {
    const secrets: RecordedSecretValues = new Map();

    const { unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { I: [{ D: new Date('2020-01-01T00:00:00Z'), R: 'r', Pw: SECRET_MASK }] },
      { I: [{ D: new Date('2024-06-30T00:00:00Z'), R: 'r', Pw: 'live-pw' }] },
      secrets
    );

    expect(unpreservablePaths).toEqual(['I[0].Pw']);
    expect(secrets.size).toBe(0);
  });

  it('refuses a Map anchor the same way — no own keys, so no evidence either', () => {
    const secrets: RecordedSecretValues = new Map();

    const { unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { I: [{ M: new Map([['a', 1]]), R: 'r', Pw: SECRET_MASK }] },
      { I: [{ M: new Map([['b', 2]]), R: 'r', Pw: 'live-pw' }] },
      secrets
    );

    expect(unpreservablePaths).toEqual(['I[0].Pw']);
    expect(secrets.size).toBe(0);
  });

  it('refuses when only the LIVE side is non-plain — an empty plain object vs a Date', () => {
    const secrets: RecordedSecretValues = new Map();

    const { unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { I: [{ E: {}, R: 'r', Pw: SECRET_MASK }] },
      { I: [{ E: new Date('2024-06-30T00:00:00Z'), R: 'r', Pw: 'live-pw' }] },
      secrets
    );

    expect(unpreservablePaths).toEqual(['I[0].Pw']);
    expect(secrets.size).toBe(0);
  });
});

describe('the WRITE path returns a non-plain object BY IDENTITY (issue #2897, write half)', () => {
  it('mask walk: a Date beside a mask survives BY IDENTITY instead of becoming {}', () => {
    const secrets: RecordedSecretValues = new Map();
    const stamp = new Date('2020-01-01T00:00:00Z');

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { LastModified: stamp, Value: SECRET_MASK },
      { LastModified: new Date('2024-06-30T00:00:00Z'), Value: LIVE },
      secrets
    );

    expect(properties['LastModified']).toBe(stamp);
    expect(properties['Value']).toBe(LIVE);
    expect(unpreservablePaths).toEqual([]);
  });

  it('mask walk: a Uint8Array beside a mask survives BY IDENTITY instead of becoming an index map', () => {
    const secrets: RecordedSecretValues = new Map();
    const bytes = new Uint8Array([1, 2, 3]);

    const { properties } = preserveLiveValuesAtMaskedLeaves(
      { SecretBinary: bytes, Value: SECRET_MASK },
      { SecretBinary: bytes, Value: LIVE },
      secrets
    );

    expect(properties['SecretBinary']).toBe(bytes);
  });

  it('token walk: a Date beside a preserved token survives BY IDENTITY instead of becoming {}', () => {
    const stamp = new Date('2020-01-01T00:00:00Z');

    const out = preserveLiveValuesAtUnresolvedTokens(
      { LastModified: stamp, Url: TOK_A },
      { LastModified: new Date('2024-06-30T00:00:00Z'), Url: 'live-url' }
    );

    expect(out['LastModified']).toBe(stamp);
    expect(out['Url']).toBe('live-url');
  });

  it('untemplated merge: a non-plain AWS value is a shape mismatch — the baseline wins, not an index map', () => {
    const result = buildRevertNewProperties(
      [{ path: 'Cfg' }] as never,
      { Cfg: { X: 1 } },
      { Cfg: new Uint8Array([1, 2, 3]) },
      { preserveUntemplated: true }
    );

    expect(result['Cfg']).toEqual({ X: 1 });
    expect(Object.keys(result['Cfg'] as Record<string, unknown>)).toEqual(['X']);
  });

  it('mask walk: a mask NESTED inside a non-plain container is REFUSED, not silently shipped', () => {
    const secrets: RecordedSecretValues = new Map();
    const weird = new (class {
      V = SECRET_MASK;
    })();

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      { W: weird, Value: SECRET_MASK },
      { W: { V: 'live-w' }, Value: LIVE },
      secrets
    );

    expect(unpreservablePaths).toEqual(['W']);
    expect(properties['W']).toBe(weird);
  });

  it('token walk rebuild: an own __proto__ key stays an OWN key there too', () => {
    const send = JSON.parse(
      '{"__proto__": {"polluted": 1}, "Url": "{{resolve:notaservice:/cdkd/r7/a}}"}'
    ) as Record<string, unknown>;

    const out = preserveLiveValuesAtUnresolvedTokens(send, { Url: 'live-url' });

    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect((out as { polluted?: unknown }).polluted).toBeUndefined();
    expect(out['Url']).toBe('live-url');
  });

  it('untemplated merge rebuild: an own __proto__ key stays an OWN key there too', () => {
    const aws = {
      Cfg: JSON.parse('{"__proto__": {"polluted": 1}, "A": "aws"}') as Record<string, unknown>,
    };

    const result = buildRevertNewProperties([{ path: 'Cfg' }] as never, { Cfg: { A: 'base' } }, aws, {
      preserveUntemplated: true,
    });

    const cfg = result['Cfg'] as Record<string, unknown>;
    expect(Object.hasOwn(cfg, '__proto__')).toBe(true);
    expect((cfg as { polluted?: unknown }).polluted).toBeUndefined();
    expect(cfg['A']).toBe('base');
  });

  it('object rebuild: an own __proto__ key stays an OWN key and never becomes the prototype', () => {
    const secrets: RecordedSecretValues = new Map();
    const send = JSON.parse(
      '{"__proto__": {"polluted": 1}, "Value": "***"}'
    ) as Record<string, unknown>;

    const { properties } = preserveLiveValuesAtMaskedLeaves(
      send,
      { Value: LIVE },
      secrets
    );

    expect(Object.hasOwn(properties, '__proto__')).toBe(true);
    expect((properties as { polluted?: unknown }).polluted).toBeUndefined();
    expect(properties['Value']).toBe(LIVE);
  });
});

describe('preserveLiveValuesAtUnresolvedTokens pairs arrays by identity/corroboration (#2893)', () => {
  it('S1: a KEYED list AWS reordered takes the CORRECT element live value, not index i', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      {
        Env: [
          { Name: 'DB', Value: TOK_A },
          { Name: 'REGION', Value: 'us-east-1' },
        ],
      },
      {
        Env: [
          { Name: 'REGION', Value: 'us-east-1' },
          { Name: 'DB', Value: 'db-live-value' },
        ],
      }
    );

    const env = out['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe('db-live-value');
    expect(env[0]!['Value']).not.toBe('us-east-1');
    expect(env[1]!['Value']).toBe('us-east-1');
  });

  it('S2: a KEYED list AWS ADDED an element to still pairs — no length gate on the identity arm', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { Env: [{ Name: 'DB', Value: TOK_A }] },
      {
        Env: [
          { Name: 'EXTRA', Value: 'added-by-aws' },
          { Name: 'DB', Value: 'db-live-value' },
        ],
      }
    );

    expect((out['Env'] as Array<Record<string, unknown>>)[0]!['Value']).toBe('db-live-value');
  });

  it('S3: a keyed element whose identity AWS NORMALISED gets no live value — the token is KEPT', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { Env: [{ Name: 'DB', Value: TOK_A }, { Name: 'REGION', Value: 'us-east-1' }] },
      { Env: [{ Name: 'db', Value: 'db-live-value' }, { Name: 'REGION', Value: 'us-east-1' }] }
    );

    expect((out['Env'] as Array<Record<string, unknown>>)[0]!['Value']).toBe(TOK_A);
  });

  it('S4: an identity field that is ITSELF a token pairs nothing and keeps the token', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { Env: [{ Name: TOK_A, Value: TOK_B }, { Name: 'REGION', Value: 'us-east-1' }] },
      { Env: [{ Name: 'resolved-name', Value: 'v' }, { Name: 'REGION', Value: 'us-east-1' }] }
    );

    const env = out['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Name']).toBe(TOK_A);
    expect(env[0]!['Value']).toBe(TOK_B);
  });

  it('S5: an UNKEYED array whose literal frame corroborates the order still preserves', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { Args: ['--pw', TOK_A] },
      { Args: ['--pw', 'live-secret-arg'] }
    );

    expect((out['Args'] as unknown[])[1]).toBe('live-secret-arg');
  });

  it('S6: an UNKEYED array AWS reordered contradicts the frame — the token is KEPT', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { Args: [TOK_A, '--verbose'] },
      { Args: ['--verbose', 'resolved-elsewhere'] }
    );

    expect((out['Args'] as unknown[])[0]).toBe(TOK_A);
    expect((out['Args'] as unknown[])[0]).not.toBe('--verbose');
    expect((out['Args'] as unknown[])[1]).toBe('--verbose');
  });

  it('S7: TWO token-carrying elements in an unkeyed array refuse — both tokens kept', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      {
        I: [
          { U: TOK_A, A: 'x' },
          { U: TOK_B, A: 'y' },
        ],
      },
      {
        I: [
          { U: 'live-x', A: 'x' },
          { U: 'live-y', A: 'y' },
        ],
      }
    );

    const items = out['I'] as Array<Record<string, unknown>>;
    expect(items[0]!['U']).toBe(TOK_A);
    expect(items[1]!['U']).toBe(TOK_B);
  });

  it('S8: a 1-vs-1 all-token array is a FORCED position — the live value is preserved', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { Args: [TOK_A] },
      { Args: ['live-value'] }
    );

    expect((out['Args'] as unknown[])[0]).toBe('live-value');
  });

  it('S8b: an ALL-TOKEN array of length 2 still refuses — zero corroborated leaves', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { Args: [TOK_A, TOK_B] },
      { Args: ['live-0', 'live-1'] }
    );

    expect((out['Args'] as unknown[])[0]).toBe(TOK_A);
    expect((out['Args'] as unknown[])[1]).toBe(TOK_B);
  });

  it('S14: a 1-vs-1 KEYED element whose identity AWS normalised still preserves — the position is forced', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { Env: [{ Name: 'DB', Value: TOK_A }] },
      { Env: [{ Name: 'db', Value: 'db-live-value' }] }
    );

    expect((out['Env'] as Array<Record<string, unknown>>)[0]!['Value']).toBe('db-live-value');
  });

  it('S15: a 1-vs-1 element with a CONTRADICTING sibling leaf still preserves the token position', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { I: [{ A: 'baseline', U: TOK_A }] },
      { I: [{ A: 'changed-live', U: 'live-secret' }] }
    );

    const item = (out['I'] as Array<Record<string, unknown>>)[0]!;
    expect(item['U']).toBe('live-secret');
    expect(item['A']).toBe('baseline');
  });

  it('S16: NESTED arrays each carrying a token are TWO wildcard slots — both tokens kept', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { Args: [[TOK_A, 'x'], [TOK_B, 'y']] },
      { Args: [['live-0', 'x'], ['live-1', 'y']] }
    );

    const args = out['Args'] as Array<unknown[]>;
    expect(args[0]![0]).toBe(TOK_A);
    expect(args[1]![0]).toBe(TOK_B);
  });

  it('S18: a CYCLIC non-plain element answers the slot count instead of overflowing it', () => {
    // The cyclic element must be non-plain: a cyclic PLAIN one overflows the enclosing walk.
    class Node {
      A = 'x';
      self: Node;
      constructor() {
        this.self = this;
      }
    }
    const cyc = new Node();

    const out = preserveLiveValuesAtUnresolvedTokens(
      { I: [cyc, { A: 'y', U: TOK_A }] },
      { I: [{ A: 'x' }, { A: 'y', U: 'live-1' }] }
    );

    const items = out['I'] as unknown[];
    expect(items[0]).toBe(cyc);
    expect((items[1] as Record<string, unknown>)['U']).toBe(TOK_A);
  });

  it('S17: a MIXED leaf (embedded token) is a contradiction, never a wildcard', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      {
        I: [
          { M: `jdbc:${TOK_A}`, U: TOK_B },
          { M: 'plain', U: 'u2' },
        ],
      },
      {
        I: [
          { M: 'jdbc:resolved-value', U: 'live-secret' },
          { M: 'plain', U: 'u2' },
        ],
      }
    );

    const items = out['I'] as Array<Record<string, unknown>>;
    expect(items[0]!['U']).toBe(TOK_B);
    expect(items[0]!['M']).toBe(`jdbc:${TOK_A}`);
  });

  it('S9: an unkeyed LENGTH mismatch keeps the token, as before', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { Args: ['--pw', TOK_A] },
      { Args: ['--pw', 'live-secret-arg', '--verbose'] }
    );

    expect((out['Args'] as unknown[])[1]).toBe(TOK_A);
  });

  it('S10: a token NESTED in a keyed element is preserved from the PAIRED element under reorder', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      {
        Defs: [
          { Name: 'app', Cfg: { Url: TOK_A } },
          { Name: 'sidecar', Cfg: { Url: 'https://fixed' } },
        ],
      },
      {
        Defs: [
          { Name: 'sidecar', Cfg: { Url: 'https://fixed' } },
          { Name: 'app', Cfg: { Url: 'https://live-app' } },
        ],
      }
    );

    const defs = out['Defs'] as Array<Record<string, unknown>>;
    expect((defs[0]!['Cfg'] as Record<string, unknown>)['Url']).toBe('https://live-app');
    expect((defs[1]!['Cfg'] as Record<string, unknown>)['Url']).toBe('https://fixed');
  });

  it('S11: a sibling element carrying a MASK abstains in corroboration but counts as a slot', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      {
        I: [
          { A: 'x', V: SECRET_MASK },
          { A: 'y', V: TOK_A },
        ],
      },
      {
        I: [
          { A: 'x', V: 'live-0' },
          { A: 'y', V: 'live-1' },
        ],
      }
    );

    const items = out['I'] as Array<Record<string, unknown>>;
    expect(items[0]!['V']).toBe(SECRET_MASK);
    expect(items[1]!['V']).toBe(TOK_A);
  });

  it('S12: a NON-PLAIN member (Date) in an unkeyed frame is a contradiction — the token is KEPT', () => {
    // Keep length 2: at 1-vs-1 the forced position pairs regardless of the frame.
    const out = preserveLiveValuesAtUnresolvedTokens(
      {
        I: [
          { T: new Date('2020-01-01T00:00:00Z'), U: TOK_A },
          { T: new Date('2021-01-01T00:00:00Z'), U: 'plain' },
        ],
      },
      {
        I: [
          { T: new Date('2020-01-01T00:00:00Z'), U: 'live-0' },
          { T: new Date('2021-01-01T00:00:00Z'), U: 'plain' },
        ],
      }
    );

    expect((out['I'] as Array<Record<string, unknown>>)[0]!['U']).toBe(TOK_A);
  });

  it('S13: an identity value that is ITSELF a token never pairs, even against a literal echo of it', () => {
    // Keep length 2: at 1-vs-1 the forced position pairs regardless of identity.
    const out = preserveLiveValuesAtUnresolvedTokens(
      {
        Env: [
          { Name: TOK_A, Value: TOK_B },
          { Name: 'REGION', Value: 'us-east-1' },
        ],
      },
      {
        Env: [
          { Name: TOK_A, Value: 'live-v' },
          { Name: 'REGION', Value: 'us-east-1' },
        ],
      }
    );

    const env = out['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Name']).toBe(TOK_A);
    expect(env[0]!['Value']).toBe(TOK_B);
  });
});

describe('pairedLiveItems refuses a WILDCARD identity value in the mask walk too (PR 2912 N1)', () => {
  it('a masked identity does not pair against a live element literally named ***', () => {
    const secrets: RecordedSecretValues = new Map();

    const { unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      {
        Tags: [
          { Name: SECRET_MASK, Value: SECRET_MASK },
          { Name: 'b', Value: 'y' },
        ],
      },
      {
        Tags: [
          { Name: SECRET_MASK, Value: 'live-secret-n1' },
          { Name: 'b', Value: 'y' },
        ],
      },
      secrets
    );

    expect(unpreservablePaths).toEqual(['Tags[0].Name', 'Tags[0].Value']);
    expect(secrets.size).toBe(0);
  });
});

describe('collectUnresolvedIntrinsicObjectPaths (#2855)', () => {
  const KEYS = (...k: string[]): ReadonlySet<string> => new Set(k);

  it('H1: names a single-key Fn::* object at a drifted top-level key', () => {
    expect(
      collectUnresolvedIntrinsicObjectPaths(
        { Value: { 'Fn::Join': ['', ['a', 'b']] }, Name: '/p' },
        KEYS('Value', 'Name')
      )
    ).toEqual(['Value']);
  });

  it('H2: names a nested Ref with its dotted path', () => {
    expect(
      collectUnresolvedIntrinsicObjectPaths(
        { Cfg: { Inner: { Ref: 'SomeResource' } } },
        KEYS('Cfg')
      )
    ).toEqual(['Cfg.Inner']);
  });

  it('H3: names an intrinsic inside an ARRAY element', () => {
    expect(
      collectUnresolvedIntrinsicObjectPaths(
        { List: ['plain', { 'Fn::GetAtt': ['R', 'Arn'] }] },
        KEYS('List')
      )
    ).toEqual(['List[1]']);
  });

  it('H4: a MULTI-key object with an Fn::-looking key is NOT an intrinsic', () => {
    expect(
      collectUnresolvedIntrinsicObjectPaths(
        { Cfg: { 'Fn::Join': ['', []], Other: 1 } },
        KEYS('Cfg')
      )
    ).toEqual([]);
  });

  it('H5: a single-key object with an ORDINARY key is not flagged, and IS descended', () => {
    expect(
      collectUnresolvedIntrinsicObjectPaths(
        { Cfg: { Only: { 'Fn::Sub': 'x-${Y}' } } },
        KEYS('Cfg')
      )
    ).toEqual(['Cfg.Only']);
  });

  it('H6: a NON-drifted top-level key is out of scope — AWS-sourced echoes cannot refuse', () => {
    expect(
      collectUnresolvedIntrinsicObjectPaths(
        { Value: { 'Fn::Join': ['', []] }, Drifted: 'x' },
        KEYS('Drifted')
      )
    ).toEqual([]);
  });

  it('H7: a non-plain object (Date, Uint8Array) is neither flagged nor descended', () => {
    expect(
      collectUnresolvedIntrinsicObjectPaths(
        { When: new Date('2020-01-01T00:00:00Z'), Blob: new Uint8Array([1]) },
        KEYS('When', 'Blob')
      )
    ).toEqual([]);
  });

  it('H8: multiple finds come back sorted, one per whole flagged leaf', () => {
    expect(
      collectUnresolvedIntrinsicObjectPaths(
        {
          B: { Ref: 'X' },
          A: { Deep: { 'Fn::Sub': ['t', { V: { Ref: 'Y' } }] } },
        },
        KEYS('A', 'B')
      )
    ).toEqual(['A.Deep', 'B']);
  });
});

describe('preserveLiveValuesAtUnresolvedTokens copies only a STRING live value (#2920)', () => {
  it('a live OBJECT at a whole-token leaf keeps the token', () => {
    const out = preserveLiveValuesAtUnresolvedTokens({ Url: TOK_A }, { Url: { Nested: 'v' } });
    expect(out['Url']).toBe(TOK_A);
  });

  it('a live ARRAY at a whole-token leaf keeps the token', () => {
    const out = preserveLiveValuesAtUnresolvedTokens({ Url: TOK_A }, { Url: ['v'] });
    expect(out['Url']).toBe(TOK_A);
  });

  it('a live NUMBER and a live NULL at a whole-token leaf keep the token', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { N: TOK_A, Z: TOK_B },
      { N: 42, Z: null }
    );
    expect(out['N']).toBe(TOK_A);
    expect(out['Z']).toBe(TOK_B);
  });

  it('POSITIVE CONTROL: a live STRING is still copied', () => {
    const out = preserveLiveValuesAtUnresolvedTokens({ Url: TOK_A }, { Url: 'live-url' });
    expect(out['Url']).toBe('live-url');
  });

  it('the forced 1-vs-1 singleton route keeps the token over a live container', () => {
    const out = preserveLiveValuesAtUnresolvedTokens({ L: [TOK_A] }, { L: [{ Nested: 'v' }] });
    expect(out['L']).toEqual([TOK_A]);
  });

  it('the KEYED route keeps the token over a live container, and still copies a string sibling', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      {
        Env: [
          { Name: 'OBJ', Value: TOK_A },
          { Name: 'STR', Value: TOK_B },
        ],
      },
      {
        Env: [
          { Name: 'STR', Value: 'str-live' },
          { Name: 'OBJ', Value: { Nested: 'v' } },
        ],
      }
    );
    const env = out['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(TOK_A);
    expect(env[1]!['Value']).toBe('str-live');
  });

  it('the corroborated-FRAME route keeps the token over a live container', () => {
    const out = preserveLiveValuesAtUnresolvedTokens(
      { L: ['anchor', TOK_A] },
      { L: ['anchor', { Nested: 'v' }] }
    );
    expect(out['L']).toEqual(['anchor', TOK_A]);
  });
});

describe('pairedLiveItems refuses a whole-TOKEN identity in the MASK walk too (#2919)', () => {
  it('a token-named send element does not pair with the live element echoing the token text', () => {
    const secrets: RecordedSecretValues = new Map();
    const corr = {
      Env: [
        { Name: TOK_A, Value: SECRET_MASK },
        { Name: 'b', Value: 'y' },
      ],
    };

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      corr,
      {
        Env: [
          { Name: TOK_A, Value: 'live-secret-2919' },
          { Name: 'b', Value: 'y' },
        ],
      },
      secrets,
      corr
    );

    expect(unpreservablePaths).toEqual(['Env[0].Value']);
    const env = properties['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(SECRET_MASK);
    expect(JSON.stringify(properties)).not.toContain('live-secret-2919');
    expect(secrets.size).toBe(0);
  });

  it('POSITIVE CONTROL: a LITERAL identity beside it still pairs and preserves', () => {
    const secrets: RecordedSecretValues = new Map();
    const corr = {
      Env: [
        { Name: 'a', Value: SECRET_MASK },
        { Name: TOK_A, Value: 'lit' },
      ],
    };

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      corr,
      {
        Env: [
          { Name: TOK_A, Value: 'lit' },
          { Name: 'a', Value: 'live-a-2919' },
        ],
      },
      secrets,
      corr
    );

    expect(unpreservablePaths).toEqual([]);
    const env = properties['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe('live-a-2919');
  });
});

describe('deepEqualUnordered treats a non-plain object as UNEQUAL unless identical (#2897)', () => {
  it('two DIFFERENT Dates at one key are a narrowing, not a match', () => {
    const delta = collectNarrowedTopLevelKeys(
      { When: new Date('2020-01-01T00:00:00Z'), Keep: 'k' },
      { When: new Date('2021-06-15T00:00:00Z'), Keep: 'k' }
    );
    expect(Object.keys(delta)).toEqual(['When']);
    expect((delta['When'] as Date).toISOString()).toBe('2021-06-15T00:00:00.000Z');
  });

  it('a Date against a `{}` is a narrowing too — the zero-own-key coincidence', () => {
    const delta = collectNarrowedTopLevelKeys({ When: new Date(0) }, { When: {} });
    expect(Object.keys(delta)).toEqual(['When']);
    expect(delta['When']).toEqual({});
  });

  it('a Uint8Array against another with the same bytes is a narrowing (a value cdkd cannot compare)', () => {
    const delta = collectNarrowedTopLevelKeys(
      { Blob: new Uint8Array([1, 2]) },
      { Blob: new Uint8Array([1, 2]) }
    );
    expect(Object.keys(delta)).toEqual(['Blob']);
  });

  it('POSITIVE CONTROL: the SAME Date object on both sides is still equal', () => {
    const when = new Date('2020-01-01T00:00:00Z');
    expect(collectNarrowedTopLevelKeys({ When: when }, { When: when })).toEqual({});
  });

  it('POSITIVE CONTROL: plain objects still compare key-order-independently', () => {
    expect(
      collectNarrowedTopLevelKeys({ Cfg: { A: 1, B: [1, 2] } }, { Cfg: { B: [1, 2], A: 1 } })
    ).toEqual({});
  });

  it('POSITIVE CONTROL: a null-prototype nested bag equals its plain twin — no narrowing', () => {
    const nested = Object.create(null) as Record<string, unknown>;
    nested['A'] = 1;
    nested['B'] = [1, 2];
    expect(Object.getPrototypeOf(nested)).toBeNull();
    expect(collectNarrowedTopLevelKeys({ Cfg: nested }, { Cfg: { B: [1, 2], A: 1 } })).toEqual({});
  });
});

describe('buildRevertNewProperties defines a top-level __proto__ overlay as an OWN key (#2899 class)', () => {
  it('the drifted __proto__ member lands in the payload, not on its prototype', () => {
    // AWS must LACK the key: if the spread already owns __proto__, plain assignment passes too.
    const desired = JSON.parse('{"__proto__": {"polluted": "base"}, "A": "a"}') as Record<
      string,
      unknown
    >;
    const aws = { A: 'a' };

    const result = buildRevertNewProperties([{ path: '__proto__' }] as never, desired, aws);

    expect(Object.hasOwn(result, '__proto__')).toBe(true);
    expect(result['__proto__']).toEqual({ polluted: 'base' });
    expect((result as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    // Assert on JSON text: `__proto__` in an object literal sets the prototype instead of an own
    // key.
    expect(JSON.stringify(result)).toContain('"__proto__":{"polluted":"base"}');
  });

  it('...and on the preserveUntemplated arm too', () => {
    const desired = JSON.parse('{"__proto__": {"polluted": "base"}}') as Record<string, unknown>;
    const aws = { Other: 1 };

    const result = buildRevertNewProperties([{ path: '__proto__' }] as never, desired, aws, {
      preserveUntemplated: true,
    });

    expect(Object.hasOwn(result, '__proto__')).toBe(true);
    expect(result['__proto__']).toEqual({ polluted: 'base' });
    expect((result as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(result['Other']).toBe(1);
  });
});

describe('the --accept path helpers and the narrowing delta treat __proto__ as an OWN key (#2899 class)', () => {
  it('setAtPath defines a top-level __proto__ as an own key on a JSON-parsed bag', () => {
    const bag = JSON.parse('{"A":"a"}') as Record<string, unknown>;

    setAtPath(bag, '__proto__', { polluted: 'accepted' });

    expect(Object.hasOwn(bag, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(bag)).toBe(Object.prototype);
    expect((bag as { polluted?: unknown }).polluted).toBeUndefined();
    expect(JSON.stringify(bag)).toContain('"__proto__":{"polluted":"accepted"}');
  });

  it('setAtPath creates a null-prototype intermediate for a nested __proto__ segment', () => {
    const bag = JSON.parse('{}') as Record<string, unknown>;

    setAtPath(bag, '__proto__.Inner', 'v');

    expect(Object.hasOwn(bag, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(bag)).toBe(Object.prototype);
    expect(JSON.stringify(bag)).toBe('{"__proto__":{"Inner":"v"}}');
  });

  it('setAtPath with undefined still yields a key JSON drops (the write-only-credential delete)', () => {
    const bag = JSON.parse('{"Keep":1,"Gone":2}') as Record<string, unknown>;
    setAtPath(bag, 'Gone', undefined);
    expect(JSON.stringify(bag)).toBe('{"Keep":1}');
  });

  it('getAtPath answers undefined for a __proto__ segment the bag does not OWN', () => {
    expect(getAtPath({ A: 'a' }, '__proto__')).toBeUndefined();
    expect(getAtPath({ A: { B: 'b' } }, 'A.__proto__')).toBeUndefined();
  });

  it('getAtPath reads an OWN __proto__ key like any other', () => {
    const bag = JSON.parse('{"__proto__":{"polluted":"base"},"A":{"B":"b"}}') as Record<
      string,
      unknown
    >;
    expect(getAtPath(bag, '__proto__')).toEqual({ polluted: 'base' });
    expect(getAtPath(bag, 'A.B')).toBe('b');
  });

  it('collectNarrowedTopLevelKeys keeps a __proto__ narrowing as an own key of the delta', () => {
    const sent = JSON.parse('{"__proto__":{"v":"sent"},"K":"k"}') as Record<string, unknown>;
    const effective = JSON.parse('{"__proto__":{"v":"effective"},"K":"k"}') as Record<
      string,
      unknown
    >;

    const delta = collectNarrowedTopLevelKeys(sent, effective);

    expect(Object.keys(delta)).toEqual(['__proto__']);
    expect(delta['__proto__']).toEqual({ v: 'effective' });
    expect((delta as { v?: unknown }).v).toBeUndefined();
  });
});

describe('own-key membership and reads across the revert helpers (PR 3124 review)', () => {
  it('mergeUntemplatedValue keeps an AWS key named `constructor` in the payload', () => {
    const result = buildRevertNewProperties(
      [{ path: 'Env.A' }] as never,
      { Env: { A: '1' } },
      { Env: { A: '2', constructor: 'ctor-live', toString: 'ts-live' } },
      { preserveUntemplated: true }
    );

    const env = result['Env'] as Record<string, unknown>;
    expect(env['A']).toBe('1');
    expect(env['constructor']).toBe('ctor-live');
    expect(env['toString']).toBe('ts-live');
    expect(JSON.parse(JSON.stringify(env))).toEqual({
      A: '1',
      constructor: 'ctor-live',
      toString: 'ts-live',
    });
  });

  it('mergeUntemplatedValue keeps a BASELINE key named `constructor` that AWS lacks', () => {
    const result = buildRevertNewProperties(
      [{ path: 'Env.A' }] as never,
      { Env: { A: '1', constructor: 'ctor-base' } },
      { Env: { A: '2' } },
      { preserveUntemplated: true }
    );

    const env = result['Env'] as Record<string, unknown>;
    expect(env['constructor']).toBe('ctor-base');
    expect(JSON.parse(JSON.stringify(env))).toEqual({ A: '1', constructor: 'ctor-base' });
  });

  it('...and the plan (findRevertUnbaselinedAwsKeys) names that key, mirroring the merge', () => {
    const named = findRevertUnbaselinedAwsKeys(
      [{ path: 'Env.A' }] as never,
      { Env: { A: '1' } },
      { Env: { A: '2', constructor: 'ctor-live' } }
    );
    expect(named).toContain('Env.constructor');
  });

  it('buildRevertNewProperties does not fabricate a __proto__ overlay the desired side does not OWN', () => {
    const result = buildRevertNewProperties(
      [{ path: '__proto__' }] as never,
      { A: 'a' },
      JSON.parse('{"A":"a"}') as Record<string, unknown>
    );
    expect(Object.hasOwn(result, '__proto__')).toBe(false);
    expect(JSON.stringify(result)).toBe('{"A":"a"}');
  });

  it('buildRevertNewProperties reads the AWS side own-key only on the untemplated arm', () => {
    const desired = JSON.parse('{"__proto__":{"constructor":"c"}}') as Record<string, unknown>;

    const result = buildRevertNewProperties([{ path: '__proto__' }] as never, desired, {}, {
      preserveUntemplated: true,
    });

    expect((result['__proto__'] as Record<string, unknown>)['constructor']).toBe('c');
  });

  it('findRevertUnbaselinedAwsKeys skips a top-level __proto__ the desired side does not OWN', () => {
    const named = findRevertUnbaselinedAwsKeys(
      [{ path: '__proto__' }] as never,
      { A: 'a' },
      JSON.parse('{"A":"a","__proto__":{"X":1}}') as Record<string, unknown>
    );
    expect(named).toEqual([]);
  });

  it('collectNarrowedTopLevelKeys records a __proto__ the echo does not OWN as a DROP', () => {
    const sent = JSON.parse('{"__proto__":{"v":"sent"},"Other":1}') as Record<string, unknown>;

    const delta = collectNarrowedTopLevelKeys(sent, { Other: 1 });

    expect(Object.keys(delta)).toEqual(['__proto__']);
    expect(delta['__proto__']).toBeUndefined();
  });

  it('the mask walk does not copy an inherited read at a __proto__ position', () => {
    const secrets: RecordedSecretValues = new Map();
    const send = JSON.parse('{"__proto__":"***","Keep":"k"}') as Record<string, unknown>;

    const { properties, unpreservablePaths } = preserveLiveValuesAtMaskedLeaves(
      send,
      { Keep: 'k' },
      secrets
    );

    expect(unpreservablePaths).toEqual(['__proto__']);
    expect(properties['__proto__']).toBe(SECRET_MASK);
  });
});

describe('preserveLiveValuesAtUnresolvedTokens preserves an EMBEDDED token by span (#2102)', () => {
  const SURVIVORS = new Set([TOK_A, TOK_B]);
  const RESOLVED = 'cdkd-2102-resolved-secret';
  const ROTATED = 'cdkd-2102-rotated-secret';
  const secretsWithResolved = (): RecordedSecretValues =>
    new Map([[RESOLVED, '{{resolve:secretsmanager:db:SecretString:pw::}}']]);

  it('keeps the live value of a single embedded token whose frame matches', () => {
    const out = preserveLiveValuesAtUnresolvedTokensWith(
      { Url: `jdbc:mysql://h/db?password=${TOK_A}`, Level: 'info' },
      { Url: 'jdbc:mysql://h/db?password=live-pw', Level: 'debug' },
      SURVIVORS,
      new Map()
    );

    expect(out['Url']).toBe('jdbc:mysql://h/db?password=live-pw');
    expect(out['Level']).toBe('info');
  });

  it('keeps the live value of a MIXED leaf whose resolved half equals AWS', () => {
    const out = preserveLiveValuesAtUnresolvedTokensWith(
      { Url: `${TOK_A}:${RESOLVED}` },
      { Url: `live-host:${RESOLVED}` },
      SURVIVORS,
      secretsWithResolved()
    );

    expect(out['Url']).toBe(`live-host:${RESOLVED}`);
  });

  it('never moves a ROTATED secret in: a resolved half that differs keeps the send string', () => {
    const send = `${TOK_A}:${RESOLVED}`;
    const out = preserveLiveValuesAtUnresolvedTokensWith(
      { Url: send },
      { Url: `live-host:${ROTATED}` },
      SURVIVORS,
      secretsWithResolved()
    );

    expect(out['Url']).toBe(send);
    expect(JSON.stringify(out)).not.toContain(ROTATED);
  });

  it('keeps the send string when a literal outside the span differs', () => {
    const send = `prefix-${TOK_A}-suffix`;
    expect(
      preserveLiveValuesAtUnresolvedTokensWith(
        { V: send },
        { V: 'prefix-x-other' },
        SURVIVORS,
        new Map()
      )['V']
    ).toBe(send);
    expect(
      preserveLiveValuesAtUnresolvedTokensWith(
        { V: send },
        { V: 'other-x-suffix' },
        SURVIVORS,
        new Map()
      )['V']
    ).toBe(send);
  });

  it('keeps the send string when AWS holds nothing, or a non-string, there', () => {
    const send = `pre-${TOK_A}`;
    expect(
      preserveLiveValuesAtUnresolvedTokensWith({ V: send }, {}, SURVIVORS, new Map())['V']
    ).toBe(send);
    expect(
      preserveLiveValuesAtUnresolvedTokensWith({ V: send }, { V: ['pre-x'] }, SURVIVORS, new Map())[
        'V'
      ]
    ).toBe(send);
  });

  it('treats a token-shaped substring that is NOT a survivor as literal frame', () => {
    const send = `${TOK_A}/${TOK_B}`;
    const out = preserveLiveValuesAtUnresolvedTokensWith(
      { V: send },
      { V: 'live/other' },
      new Set([TOK_A]),
      new Map()
    );

    expect(out['V']).toBe(send);
  });

  it('refuses a wildcard span overlapping a resolved plaintext that spells the same token', () => {
    const plaintext = `x${TOK_A}y`;
    const secrets: RecordedSecretValues = new Map([
      [plaintext, '{{resolve:secretsmanager:odd:SecretString:pw::}}'],
    ]);
    const send = `${plaintext}`;
    const out = preserveLiveValuesAtUnresolvedTokensWith(
      { V: send },
      { V: 'xLEAKEDy' },
      SURVIVORS,
      secrets
    );

    expect(out['V']).toBe(send);
  });

  it('a mixed leaf in an UNKEYED array still contradicts the pairing, even with survivors', () => {
    const out = preserveLiveValuesAtUnresolvedTokensWith(
      {
        I: [
          { M: `jdbc:${TOK_A}`, U: TOK_B },
          { M: 'plain', U: 'u2' },
        ],
      },
      {
        I: [
          { M: 'jdbc:resolved-value', U: 'live-secret' },
          { M: 'plain', U: 'u2' },
        ],
      },
      SURVIVORS,
      new Map()
    );

    const items = out['I'] as Array<Record<string, unknown>>;
    expect(items[0]!['M']).toBe(`jdbc:${TOK_A}`);
    expect(items[0]!['U']).toBe(TOK_B);
  });

  it('preserves an embedded token inside a KEYED array element', () => {
    const out = preserveLiveValuesAtUnresolvedTokensWith(
      {
        Env: [
          { Name: 'B', Value: 'b' },
          { Name: 'URL', Value: `https://${TOK_A}/x` },
        ],
      },
      {
        Env: [
          { Name: 'URL', Value: 'https://live.example/x' },
          { Name: 'B', Value: 'b' },
        ],
      },
      SURVIVORS,
      new Map()
    );

    const env = out['Env'] as Array<Record<string, unknown>>;
    expect(env[1]).toEqual({ Name: 'URL', Value: 'https://live.example/x' });
  });
});
