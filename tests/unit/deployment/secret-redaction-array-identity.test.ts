import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import {
  scrubResourceRecord as scrubResourceRecordRaw,
  clearRecordedSecretExpressions,
  recordSecretExpression,
  SECRET_MASK,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  STATE_DERIVED_RULES,
  STATE_SOURCED_READBACK_RULES,
  STATE_SOURCED_CROSS_GENERATION_RULES,
  STATE_SOURCED_BASELINE_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

/**
 * Models the deploy persist path, whose observed bag is marked same-generation; unmarked takes
 * other rules.
 */
const scrubResourceRecord = <
  T extends {
    properties: Record<string, unknown>;
    attributes?: Record<string, unknown>;
    observedProperties?: Record<string, unknown>;
  },
>(
  record: T,
  ...rest: Parameters<typeof scrubResourceRecordRaw<T>> extends [T, ...infer R] ? R : never
): T =>
  scrubResourceRecordRaw(record, rest[0], rest[1], rest[2], {
    observed: 'same-generation',
    ...rest[3],
  });

const EXPR = '{{resolve:secretsmanager:app/db:SecretString:password}}';
const PLAINTEXT = 'the-real-resolved-secret-value';
const PUBLIC_EXPR = '{{resolve:ssm:/app/public-host}}';
const PUBLIC_VALUE = 'public-host-value';

function taskDefinitionProperties(): Record<string, unknown> {
  return {
    Family: 'cdkd-array-secret',
    ContainerDefinitions: [
      {
        Name: 'app',
        Image: 'public.ecr.aws/docker/library/busybox:latest',
        Environment: [
          { Name: 'DB_PASSWORD', Value: EXPR },
          { Name: 'MODE', Value: 'production' },
        ],
      },
      {
        Name: 'sidecar',
        Image: 'public.ecr.aws/docker/library/busybox:latest',
        Environment: [{ Name: 'ROLE', Value: 'sidecar' }],
      },
    ],
  };
}

/** Both list levels are reordered on purpose: that reorder is why `descendArrays: false` exists. */
function taskDefinitionObserved(): Record<string, unknown> {
  return {
    Family: 'cdkd-array-secret',
    ContainerDefinitions: [
      {
        Name: 'sidecar',
        Image: 'public.ecr.aws/docker/library/busybox:latest',
        Environment: [{ Name: 'ROLE', Value: 'sidecar' }],
      },
      {
        Name: 'app',
        Image: 'public.ecr.aws/docker/library/busybox:latest',
        Environment: [
          { Name: 'MODE', Value: 'production' },
          { Name: 'DB_PASSWORD', Value: PLAINTEXT },
        ],
      },
    ],
  };
}

function envValue(bag: unknown, container: string, name: string): unknown {
  const defs = (bag as Record<string, unknown>)['ContainerDefinitions'] as Array<
    Record<string, unknown>
  >;
  const def = defs.find((d) => d['Name'] === container)!;
  const env = def['Environment'] as Array<Record<string, unknown>>;
  return env.find((e) => e['Name'] === name)?.['Value'];
}

describe('secret-redaction - keyed array descent (issue #1915)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('redacts an array-nested secret on the unchanged path with an EMPTY secrets map', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: taskDefinitionProperties(),
        observedProperties: taskDefinitionObserved(),
      },
      new Map()
    );

    expect(envValue(scrubbed.observedProperties, 'app', 'DB_PASSWORD')).toBe(EXPR);
    expect(JSON.stringify(scrubbed)).not.toContain(PLAINTEXT);
    expect(envValue(scrubbed.observedProperties, 'app', 'MODE')).toBe('production');
    expect(envValue(scrubbed.observedProperties, 'sidecar', 'ROLE')).toBe('sidecar');
  });

  it('does not key on `StatusCode`: it is no identity in arbitrary JSON (go-to-k/cdkd#8693)', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: {
          Integration: {
            Type: 'MOCK',
            IntegrationResponses: [
              { StatusCode: '200', ResponseTemplates: { 'application/json': 'ok' } },
              { StatusCode: '400', ResponseTemplates: { 'application/json': EXPR } },
            ],
          },
          MethodResponses: [{ StatusCode: '200' }, { StatusCode: '400' }],
        },
        observedProperties: {
          Integration: {
            Type: 'MOCK',
            IntegrationResponses: [
              { StatusCode: '400', ResponseTemplates: { 'application/json': PLAINTEXT } },
              { StatusCode: '200', ResponseTemplates: { 'application/json': 'ok' } },
            ],
          },
          MethodResponses: [{ StatusCode: '400' }, { StatusCode: '200' }],
        },
      },
      new Map()
    );

    const responses = (scrubbed.observedProperties!['Integration'] as Record<string, unknown>)[
      'IntegrationResponses'
    ] as Array<Record<string, unknown>>;
    const byCode = (code: string) =>
      (responses.find((r) => r['StatusCode'] === code)!['ResponseTemplates'] as Record<string, unknown>)[
        'application/json'
      ];
    void byCode;
    expect(JSON.stringify(scrubbed)).not.toContain(PLAINTEXT);
  });

  it('keys on `Key` as well, for the Tags[] shape', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: {
          Tags: [
            { Key: 'owner', Value: 'platform' },
            { Key: 'db-password', Value: EXPR },
          ],
        },
        observedProperties: {
          Tags: [
            { Key: 'db-password', Value: PLAINTEXT },
            { Key: 'owner', Value: 'platform' },
          ],
        },
      },
      new Map()
    );

    const tags = (scrubbed.observedProperties!['Tags'] as Array<Record<string, unknown>>).find(
      (t) => t['Key'] === 'db-password'
    )!;
    expect(tags['Value']).toBe(EXPR);
    expect(JSON.stringify(scrubbed)).not.toContain(PLAINTEXT);
  });

  it('refuses to pair a keyless array rather than mis-assigning by position', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Command: [EXPR, 'serve'] },
        observedProperties: { Command: ['serve', PLAINTEXT] },
      },
      new Map()
    );

    expect(scrubbed.observedProperties!['Command']).toEqual(['serve', SECRET_MASK]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(PLAINTEXT);
  });

  // The expression sits on the LAST source duplicate so a missing uniqueness check writes it onto
  // both leaves.
  it('refuses to pair when the identity value repeats within an array', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: {
          Environment: [
            { Name: 'DUP', Value: 'plain' },
            { Name: 'DUP', Value: EXPR },
          ],
        },
        observedProperties: {
          Environment: [
            { Name: 'DUP', Value: PLAINTEXT },
            { Name: 'DUP', Value: 'plain' },
          ],
        },
      },
      new Map()
    );

    expect(scrubbed.observedProperties!['Environment']).toEqual([
      { Name: 'DUP', Value: SECRET_MASK },
      { Name: 'DUP', Value: 'plain' },
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  // Keep the map empty and the literal unrelated: needles would let this pass with keyed pairing
  // dead.
  it('leaves an unpaired element alone rather than fabricating a partner', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Environment: [{ Name: 'KNOWN', Value: EXPR }] },
        observedProperties: {
          Environment: [
            { Name: 'KNOWN', Value: PLAINTEXT },
            { Name: 'ADDED_OUT_OF_BAND', Value: 'an-unrelated-literal' },
          ],
        },
      },
      new Map(),
      { Environment: [{ Name: 'KNOWN', Value: EXPR }] }
    );

    const env = scrubbed.observedProperties!['Environment'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(EXPR);
    expect(env[1]!['Value']).toBe('an-unrelated-literal');
    expect(env[1]!['Value']).not.toBe(EXPR);
  });

  it('does NOT persist a public ssm expression reached through a keyed pairing', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Environment: [{ Name: 'HOST', Value: PUBLIC_VALUE }] },
        observedProperties: { Environment: [{ Name: 'HOST', Value: PUBLIC_VALUE }] },
      },
      new Map([[PLAINTEXT, EXPR]]),
      { Environment: [{ Name: 'HOST', Value: PUBLIC_EXPR }] }
    );

    const env = scrubbed.observedProperties!['Environment'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(PUBLIC_VALUE);
  });

  it('falls through to the next identity key when the first one is degenerate', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: {
          Entries: [
            { Name: 'same', Key: 'public', Value: 'plain' },
            { Name: 'same', Key: 'secret', Value: EXPR },
          ],
        },
        observedProperties: {
          Entries: [
            { Name: 'same', Key: 'secret', Value: PLAINTEXT },
            { Name: 'same', Key: 'public', Value: 'plain' },
          ],
        },
      },
      new Map()
    );

    const entries = scrubbed.observedProperties!['Entries'] as Array<Record<string, unknown>>;
    expect(entries.find((e) => e['Key'] === 'secret')!['Value']).toBe(EXPR);
    expect(JSON.stringify(scrubbed)).not.toContain(PLAINTEXT);
  });

  // Single-element arrays on purpose: with two empty names the uniqueness check refuses first.
  it('refuses an EMPTY identity value rather than pairing on it', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Entries: [{ Name: '', Value: EXPR }] },
        observedProperties: { Entries: [{ Name: '', Value: 'an-unrelated-literal' }] },
      },
      new Map()
    );

    expect(scrubbed.observedProperties!['Entries']).toEqual([
      { Name: '', Value: SECRET_MASK },
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  // Same id on both sides on purpose: otherwise nothing could pair and the type check goes
  // untested.
  it.each([
    ['a non-string identity', 1],
    ['a null identity', null],
    ['a boolean identity', true],
  ])('refuses %s rather than pairing on it', (_label, id) => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Entries: [{ Name: id, Value: EXPR }] },
        observedProperties: { Entries: [{ Name: id, Value: 'an-unrelated-literal' }] },
      },
      new Map()
    );
    expect(scrubbed.observedProperties!['Entries']).toEqual([
      { Name: id, Value: SECRET_MASK },
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  it('refuses when only one side carries the identity field', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Entries: [{ Name: 'db', Value: EXPR }] },
        observedProperties: { Entries: [{ Value: 'an-unrelated-literal' }] },
      },
      new Map()
    );
    expect(scrubbed.observedProperties!['Entries']).toEqual([{ Value: SECRET_MASK }]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  // Duplicates on the SOURCE side only: with duplicates in the bag too, the bag check refuses
  // first.
  it('refuses when the SOURCE side has duplicate identities', () => {
    const OTHER_EXPR = '{{resolve:secretsmanager:app/other:SecretString:password}}';
    const scrubbed = scrubResourceRecord(
      {
        properties: {
          Entries: [
            { Name: 'db', Value: EXPR },
            { Name: 'db', Value: OTHER_EXPR },
          ],
        },
        observedProperties: { Entries: [{ Name: 'db', Value: PLAINTEXT }] },
      },
      new Map()
    );
    expect(scrubbed.observedProperties!['Entries']).toEqual([
      { Name: 'db', Value: SECRET_MASK },
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(OTHER_EXPR);
  });

  it('falls back to positional when a keyed pairing matches NOTHING', () => {
    const EXPR_A = '{{resolve:secretsmanager:app/a:SecretString:pw}}';
    const EXPR_B = '{{resolve:secretsmanager:app/b:SecretString:pw}}';
    const SHARED = 'one-value-two-references';
    const secrets: RecordedSecretValues = new Map([[SHARED, EXPR_B]]);

    const persisted = redactSecretsForState(
      {
        Env: [
          { Name: 'normalised-a', Value: SHARED },
          { Name: 'normalised-b', Value: SHARED },
        ],
      },
      secrets,
      {
        Env: [
          { Name: 'A', Value: EXPR_A },
          { Name: 'B', Value: EXPR_B },
        ],
      },
      STATE_DERIVED_RULES
    );

    const env = (persisted as Record<string, unknown>)['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(EXPR_A);
    expect(env[1]!['Value']).toBe(EXPR_B);
  });

  it('refuses an identity field inherited from the prototype chain', () => {
    const inherited = Object.assign(Object.create({ Name: 'db' }) as object, {
      Value: 'an-unrelated-literal',
    });
    const scrubbed = scrubResourceRecord(
      {
        properties: { Entries: [{ Name: 'db', Value: EXPR }] },
        observedProperties: { Entries: [inherited] },
      },
      new Map()
    );
    const entries = scrubbed.observedProperties!['Entries'] as Array<Record<string, unknown>>;
    expect(entries[0]!['Value']).toBe('an-unrelated-literal');
  });

  it('pairs correctly when the source array is longer than the bag', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: {
          Entries: [
            { Name: 'gone', Value: EXPR },
            { Name: 'db', Value: EXPR },
          ],
        },
        observedProperties: { Entries: [{ Name: 'db', Value: PLAINTEXT }] },
      },
      new Map()
    );
    expect(scrubbed.observedProperties!['Entries']).toEqual([{ Name: 'db', Value: EXPR }]);
  });

  // The pairing sits at its own index, so only the length conjunct stops `x` taking `source[0]`.
  it('does NOT position an unpaired element when only the LENGTHS differ', () => {
    const EXPR_A = '{{resolve:secretsmanager:app/a:SecretString:pw}}';
    const EXPR_B = '{{resolve:secretsmanager:app/b:SecretString:pw}}';
    const EXPR_C = '{{resolve:secretsmanager:app/c:SecretString:pw}}';
    const PLAIN_B = 'resolved-value-of-b';

    const persisted = redactSecretsForState(
      {
        Env: [
          { Name: 'x', Value: 'an-unrelated-literal' },
          { Name: 'b', Value: PLAIN_B },
        ],
      },
      new Map([[PLAIN_B, EXPR_B]]),
      {
        Env: [
          { Name: 'a', Value: EXPR_A },
          { Name: 'b', Value: EXPR_B },
          { Name: 'c', Value: EXPR_C },
        ],
      },
      STATE_DERIVED_RULES
    );

    const env = (persisted as Record<string, unknown>)['Env'] as Array<Record<string, unknown>>;
    expect(env[1]!['Value']).toBe(EXPR_B);
    expect(env[0]!['Value']).toBe('an-unrelated-literal');
    expect(env[0]!['Value']).not.toBe(EXPR_A);
  });

  it('refuses to pair when the IDENTITY FIELD itself holds the secret', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Entries: [{ Name: EXPR, Value: 'plain' }] },
        observedProperties: { Entries: [{ Name: PLAINTEXT, Value: 'plain' }] },
      },
      new Map()
    );
    expect(scrubbed.observedProperties!['Entries']).toEqual([
      { Name: SECRET_MASK, Value: 'plain' },
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  it('reaches a secret nested in an array of ARRAYS once the positions corroborate', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Matrix: [[{ Name: 'db', Value: EXPR }]] },
        observedProperties: { Matrix: [[{ Name: 'db', Value: PLAINTEXT }]] },
      },
      new Map()
    );
    expect(scrubbed.observedProperties!['Matrix']).toEqual([[{ Name: 'db', Value: EXPR }]]);
    expect(JSON.stringify(scrubbed)).not.toContain(PLAINTEXT);
  });

  // Keep inner elements keyless: with `Name`, keyed descent refuses and the outer anchor gate goes
  // untested.
  it('does NOT reach an array of ARRAYS whose outer list was REORDERED', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Matrix: [['--pw', EXPR], ['--verbose', 'plain']] },
        observedProperties: { Matrix: [['--verbose', 'plain'], ['--pw', PLAINTEXT]] },
      },
      new Map()
    );
    expect(scrubbed.observedProperties!['Matrix']).toEqual([
      ['--verbose', 'plain'],
      ['--pw', SECRET_MASK],
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  it('prefers keyed over positional when an equal-length list is REORDERED', () => {
    const EXPR_A = '{{resolve:secretsmanager:app/a:SecretString:pw}}';
    const EXPR_B = '{{resolve:secretsmanager:app/b:SecretString:pw}}';
    const PLAIN_A = 'resolved-value-of-a';
    const PLAIN_B = 'resolved-value-of-b';
    const secrets: RecordedSecretValues = new Map([
      [PLAIN_A, EXPR_A],
      [PLAIN_B, EXPR_B],
    ]);

    const persisted = redactSecretsForState(
      {
        Env: [
          { Name: 'B', Value: PLAIN_B },
          { Name: 'A', Value: PLAIN_A },
        ],
      },
      secrets,
      {
        Env: [
          { Name: 'A', Value: EXPR_A },
          { Name: 'B', Value: EXPR_B },
        ],
      },
      STATE_DERIVED_RULES
    );

    const env = (persisted as Record<string, unknown>)['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(EXPR_B);
    expect(env[1]!['Value']).toBe(EXPR_A);
  });

  it('gives an unpaired element its POSITIONAL partner when positional would be exact', () => {
    const EXPR_A = '{{resolve:secretsmanager:app/a:SecretString:pw}}';
    const EXPR_B = '{{resolve:secretsmanager:app/b:SecretString:pw}}';
    const SHARED = 'one-value-two-references';
    const secrets: RecordedSecretValues = new Map([[SHARED, EXPR_B]]);

    const persisted = redactSecretsForState(
      {
        Env: [
          { Name: 'RENAMED', Value: SHARED },
          { Name: 'B', Value: SHARED },
        ],
      },
      secrets,
      {
        Env: [
          { Name: 'A', Value: EXPR_A },
          { Name: 'B', Value: EXPR_B },
        ],
      },
      STATE_DERIVED_RULES
    );

    const env = (persisted as Record<string, unknown>)['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(EXPR_A);
    expect(env[1]!['Value']).toBe(EXPR_B);
  });

  it('does NOT position an unpaired element when the pairings are out of order', () => {
    const EXPR_A = '{{resolve:secretsmanager:app/a:SecretString:pw}}';
    const EXPR_B = '{{resolve:secretsmanager:app/b:SecretString:pw}}';

    const persisted = redactSecretsForState(
      {
        Env: [
          { Name: 'B', Value: 'resolved-b' },
          { Name: 'RENAMED', Value: 'resolved-a' },
        ],
      },
      new Map([
        ['resolved-a', EXPR_A],
        ['resolved-b', EXPR_B],
      ]),
      {
        Env: [
          { Name: 'A', Value: EXPR_A },
          { Name: 'B', Value: EXPR_B },
        ],
      },
      STATE_DERIVED_RULES
    );

    const env = (persisted as Record<string, unknown>)['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(EXPR_B);
    expect(env[1]!['Value']).toBe(EXPR_A);
  });

  it('still redacts the paired element when another has no partner and the map is empty', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Env: [{ Name: 'db', Value: EXPR }] },
        observedProperties: {
          Env: [
            { Name: 'db', Value: PLAINTEXT },
            { Name: 'ADDED_BY_AWS', Value: 'a-default' },
          ],
        },
      },
      new Map()
    );

    const env = scrubbed.observedProperties!['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(EXPR);
    expect(env[1]!['Value']).toBe('a-default');
  });

  // Keep the ssm reference unrecorded: `secretsmanager` is trusted by spelling and passes without
  // the flag.
  it('carries trustAnyExpression through a keyed array element', () => {
    const unrecordedSsm = '{{resolve:ssm:/legacy/db/password}}';
    const scrubbed = scrubResourceRecord(
      {
        properties: { Env: [{ Name: 'db', Value: unrecordedSsm }] },
        observedProperties: { Env: [{ Name: 'db', Value: PLAINTEXT }] },
      },
      new Map()
    );

    const env = scrubbed.observedProperties!['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(unrecordedSsm);
  });

  // Keep the elements REORDERED and one literal changed: the pairings by position and by content
  // would otherwise redact this and hide a widened key list.
  it('does not key on a field outside ARRAY_IDENTITY_KEYS', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: {
          Entries: [
            { Value: 'id-1', Data: EXPR },
            { Value: 'id-2', Data: 'plain' },
          ],
        },
        observedProperties: {
          Entries: [
            { Value: 'id-2', Data: 'edited' },
            { Value: 'id-1', Data: 'an-unrelated-literal' },
          ],
        },
      },
      new Map()
    );

    expect(scrubbed.observedProperties!['Entries']).toEqual([
      { Value: 'id-2', Data: SECRET_MASK },
      { Value: 'id-1', Data: SECRET_MASK },
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  it('redacts a TOKEN-SHAPED plaintext nested inside a keyed array', () => {
    const TOKEN_SHAPED = '{{resolve:secretsmanager:decoy/other:SecretString:key}}';
    const scrubbed = scrubResourceRecord(
      {
        properties: {
          Containers: [{ Name: 'app', Env: [{ Name: 'DB_PASSWORD', Value: EXPR }] }],
        },
        observedProperties: {
          Containers: [{ Name: 'app', Env: [{ Name: 'DB_PASSWORD', Value: TOKEN_SHAPED }] }],
        },
      },
      new Map()
    );

    const containers = scrubbed.observedProperties!['Containers'] as Array<Record<string, unknown>>;
    const env = containers[0]!['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(EXPR);
    expect(JSON.stringify(scrubbed)).not.toContain('decoy/other');
  });

  // The unpaired plaintext is left out of the map so only positioning can supply its expression.
  it('never gives two elements the same source partner', () => {
    const EXPR_A = '{{resolve:secretsmanager:app/a:SecretString:pw}}';
    const EXPR_Y = '{{resolve:secretsmanager:app/y:SecretString:pw}}';
    const PLAIN_A = 'resolved-value-of-a';

    const persisted = redactSecretsForState(
      {
        Env: [
          { Name: 'a', Value: PLAIN_A },
          { Name: 'x', Value: 'unresolvable-here' },
        ],
      },
      new Map([[PLAIN_A, EXPR_A]]),
      {
        Env: [
          { Name: 'a', Value: EXPR_A },
          { Name: 'y', Value: EXPR_Y },
        ],
      },
      STATE_DERIVED_RULES
    );

    const env = (persisted as Record<string, unknown>)['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(EXPR_A);
    expect(env[1]!['Value']).toBe(EXPR_Y);
    expect(env[1]!['Value']).not.toBe(env[0]!['Value']);
  });

  it('still reaches positional descent when NOTHING pairs and the map is empty', () => {
    const EXPR_A = '{{resolve:secretsmanager:app/a:SecretString:pw}}';
    const EXPR_B = '{{resolve:secretsmanager:app/b:SecretString:pw}}';

    const persisted = redactSecretsForState(
      {
        Env: [
          { Name: 'renamed-a', Value: 'resolved-a' },
          { Name: 'renamed-b', Value: 'resolved-b' },
        ],
      },
      new Map(),
      {
        Env: [
          { Name: 'a', Value: EXPR_A },
          { Name: 'b', Value: EXPR_B },
        ],
      },
      STATE_DERIVED_RULES
    );

    const env = (persisted as Record<string, unknown>)['Env'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(EXPR_A);
    expect(env[1]!['Value']).toBe(EXPR_B);
  });

  it('pairs by key when a descendArrays caller sees a length change', () => {
    const secrets: RecordedSecretValues = new Map([[PLAINTEXT, EXPR]]);

    const persisted = redactSecretsForState(
      {
        Environment: [
          { Name: 'EXTRA', Value: 'added-by-the-provider' },
          { Name: 'DB_PASSWORD', Value: PLAINTEXT },
        ],
      },
      secrets,
      { Environment: [{ Name: 'DB_PASSWORD', Value: EXPR }] },
      STATE_DERIVED_RULES
    );

    const env = (persisted as Record<string, unknown>)['Environment'] as Array<
      Record<string, unknown>
    >;
    expect(env[0]!['Value']).toBe('added-by-the-provider');
    expect(env[1]!['Value']).toBe(EXPR);
  });
});

describe('secret-redaction - readback refusal (issue #1926)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  const PUBLIC_SSM = '{{resolve:ssm:/app/public-host}}';
  const SECURE_SSM = '{{resolve:ssm:/app/secure-token}}';

  const refuse = (bag: unknown, source: unknown): unknown =>
    redactSecretsForState(bag, new Map<string, string>(), source, STATE_SOURCED_BASELINE_RULES);

  it('substitutes a MIXED leaf the whole-token arm cannot reach', () => {
    const out = refuse(
      { Url: `postgres://u:${PLAINTEXT}@host` },
      { Url: `postgres://u:${EXPR}@host` }
    );
    expect((out as Record<string, unknown>)['Url']).toBe(`postgres://u:${EXPR}@host`);
  });

  it('does NOT write a scalar over a CONTAINER the readback reported', () => {
    expect(refuse({ Foo: { a: 1, b: 'plain' } }, { Foo: EXPR })).toEqual({
      Foo: { a: 1, b: SECRET_MASK },
    });
    expect(refuse({ Foo: [1, 2] }, { Foo: EXPR })).toEqual({ Foo: [1, 2] });
    expect(refuse({ Foo: 42 }, { Foo: EXPR })).toEqual({ Foo: 42 });
  });

  it('EMPTY MAP: a mixed `{{resolve:ssm:` leaf is REFUSED, not read as public', () => {
    const token = '{{resolve:ssm:cdkd-test-dynref-secure-123456789012}}';
    const expr = `postgres://app-svc:${token}@db.us-east-1.internal:5432/app`;
    const plain = 'postgres://app-svc:the-decrypted-value@db.us-east-1.internal:5432/app';

    const out = redactSecretsForState(
      { Url: plain },
      new Map<string, string>(),
      { Url: expr },
      STATE_SOURCED_READBACK_RULES
    ) as Record<string, unknown>;

    expect(out['Url']).toBe(expr);
    expect(JSON.stringify(out)).not.toContain('the-decrypted-value');
  });

  it('EMPTY MAP: the same leaf through scrubResourceRecord, as the commands reach it', () => {
    const token = '{{resolve:ssm:/app/secure-token}}';
    const expr = `postgres://u:${token}@host`;

    const scrubbed = scrubResourceRecord(
      {
        properties: { Env: { Url: expr } },
        observedProperties: { Env: { Url: 'postgres://u:decrypted-secret@host' } },
      },
      new Map<string, string>()
    );

    expect(scrubbed.observedProperties!['Env']).toEqual({ Url: expr });
    expect(JSON.stringify(scrubbed)).not.toContain('decrypted-secret');
  });

  it('EMPTY MAP: threads the map through the KEYED-ARRAY arm, not just the object one', () => {
    const mixed = `postgres://u:${SECURE_SSM}@host`;
    const out = redactSecretsForState(
      {
        ContainerDefinitions: [
          { Name: 'app', Environment: [{ Name: 'DB_URL', Value: 'postgres://u:decrypted-secret@host' }] },
        ],
      },
      new Map<string, string>(),
      { ContainerDefinitions: [{ Name: 'app', Environment: [{ Name: 'DB_URL', Value: mixed }] }] },
      STATE_SOURCED_READBACK_RULES
    ) as Record<string, unknown>;
    const env = (
      (out['ContainerDefinitions'] as Record<string, unknown>[])[0]!['Environment'] as Record<
        string,
        unknown
      >[]
    )[0]!;
    expect(env['Value']).toBe(mixed);
    expect(JSON.stringify(out)).not.toContain('decrypted-secret');
  });

  it('POPULATED MAP: a PUBLIC ssm reference stays RESOLVED inside a mixed leaf (issue #1901)', () => {
    // The map is non-empty but holds another secret: a resolution pass is what licenses "public".
    const out = redactSecretsForState(
      { Url: 'pre-public-host-post' },
      new Map<string, string>([['unrelated-secret', EXPR]]),
      { Url: `pre-${PUBLIC_SSM}-post` },
      STATE_SOURCED_READBACK_RULES
    ) as Record<string, unknown>;
    expect(out['Url']).toBe('pre-public-host-post');
  });

  it('still refuses a mixed leaf whose ssm reference was RECORDED as secret', () => {
    recordSecretExpression(SECURE_SSM);
    const out = redactSecretsForState(
      { Url: 'pre-decrypted-post' },
      new Map<string, string>([['unrelated-secret', EXPR]]),
      { Url: `pre-${SECURE_SSM}-post` },
      STATE_SOURCED_READBACK_RULES
    ) as Record<string, unknown>;
    expect(out['Url']).toBe(`pre-${SECURE_SSM}-post`);
  });

  it('refuses a mixed `ssm-secure:` leaf, which the public test must not catch', () => {
    const secure = '{{resolve:ssm-secure:/app/token}}';
    expect(refuse({ Url: 'pre-x-post' }, { Url: `pre-${secure}-post` })).toEqual({
      Url: `pre-${secure}-post`,
    });
  });

  it('applies on the DEPLOY path: scrubResourceRecord with an empty map and no template bag', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Env: { Url: `postgres://u:${EXPR}@host` } },
        observedProperties: { Env: { Url: `postgres://u:${PLAINTEXT}@host` } },
      },
      new Map<string, string>()
    );

    expect(scrubbed.observedProperties!['Env']).toEqual({ Url: `postgres://u:${EXPR}@host` });
    expect(JSON.stringify(scrubbed)).not.toContain(PLAINTEXT);
  });

  it('CLOSED (issue #2012): an observed KEY the source does not carry is redacted BY VALUE', () => {
    const out = redactSecretsForState(
      { Password: PLAINTEXT, MasterPassword: PLAINTEXT },
      new Map<string, string>(),
      { Password: EXPR },
      STATE_SOURCED_READBACK_RULES
    ) as Record<string, unknown>;

    expect(out['Password']).toBe(EXPR);
    expect(out['MasterPassword']).toBe(EXPR);
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('leaves an observed KEY holding an UNRELATED value alone', () => {
    const out = redactSecretsForState(
      { Password: PLAINTEXT, MemorySize: 'one-thousand-and-twenty-four' },
      new Map<string, string>(),
      { Password: EXPR },
      STATE_SOURCED_READBACK_RULES
    ) as Record<string, unknown>;

    expect(out['Password']).toBe(EXPR);
    expect(out['MemorySize']).toBe('one-thousand-and-twenty-four');
  });

  it('keeps an own `__proto__` key as DATA in the VALUE-SCAN walk too', () => {
    const secrets = new Map<string, string>([[PLAINTEXT, EXPR]]);
    const out = redactSecretsForState(
      JSON.parse(`{"Pw":"${PLAINTEXT}","__proto__":{"polluted":true}}`) as Record<string, unknown>,
      secrets
    );

    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect((out as Record<string, unknown>)['Pw']).toBe(EXPR);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('does NOT apply to `cdkd scrub`s CROSS-GENERATION observed walk', () => {
    const out = redactSecretsForState(
      { Url: `postgres://u:${PLAINTEXT}@host` },
      new Map<string, string>(),
      { Url: `postgres://u:${EXPR}@host` },
      STATE_SOURCED_CROSS_GENERATION_RULES
    );
    expect((out as Record<string, unknown>)['Url']).toBe(`postgres://u:${PLAINTEXT}@host`);
  });
});
