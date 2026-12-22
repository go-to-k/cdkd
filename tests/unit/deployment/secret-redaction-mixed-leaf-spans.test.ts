import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import {
  scrubResourceRecord,
  clearRecordedSecretExpressions,
  type RecordedSecretValues,
  SECRET_MASK,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  type PathSourceRules,
  TEMPLATE_DERIVED_RULES,
  TEMPLATE_SOURCED_RULES,
  STATE_SOURCED_READBACK_RULES,
  STATE_SOURCED_CROSS_GENERATION_RULES,
  STATE_DERIVED_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

const SM_TOKEN = '{{resolve:secretsmanager:appdb/creds:SecretString:password}}';

const MIXED_LEAF = `jdbc://appdb:${SM_TOKEN}@host`;

// `appdb` must be long enough to be a needle (MIN_NEEDLE_LENGTH).
const SSM_EXPR = '{{resolve:ssm:/app/dbname}}';
const SSM_PLAINTEXT = 'appdb';

const MIXED_LEAF_REDACTED = `jdbc://${SSM_EXPR}:${SM_TOKEN}@host`;

const MANGLED = `jdbc://${SSM_EXPR}:{{resolve:secretsmanager:${SSM_EXPR}/creds:SecretString:password}}@host`;

const TOKEN_SHAPED_PLAINTEXT = '{{resolve:secretsmanager:decoy/other:SecretString:key}}';
const TOKEN_SHAPED_EXPR = '{{resolve:secretsmanager:app/db:SecretString:password}}';

const STRADDLING_PLAINTEXT = 'pw{{resolve:ssm:/a/b}}tail';
const STRADDLING_EXPR = '{{resolve:secretsmanager:S:SecretString:password}}';

const CONTAINING_PLAINTEXT = '{{resolve:ssm:/a/b}}tail';

function ssmSecrets(): RecordedSecretValues {
  return new Map([[SSM_PLAINTEXT, SSM_EXPR]]);
}

describe('secret-redaction - one rule over the whole leaf, spans excepted (issue #1935)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('STRICTLY INSIDE: keeps a span whose text merely CONTAINS a needle', () => {
    const out = redactSecretsForState({ Url: MIXED_LEAF }, ssmSecrets()) as Record<string, unknown>;

    expect(out['Url']).toBe(MIXED_LEAF_REDACTED);
    expect(out['Url']).not.toBe(MANGLED);
    expect(out['Url'] as string).not.toMatch(/\{\{resolve:[^}]*\{\{resolve:/);
  });

  it('STRICTLY INSIDE: a needle occurring ONLY inside a span leaves the leaf byte-identical', () => {
    const leaf = `dsn=${SM_TOKEN};timeout=30`;
    const out = redactSecretsForState({ Url: leaf }, ssmSecrets()) as Record<string, unknown>;

    expect(out['Url']).toBe(leaf);
  });

  it('DISJOINT: still redacts a needle outside every span', () => {
    const out = redactSecretsForState(
      { Url: `jdbc://appdb:pw@host` },
      ssmSecrets()
    ) as Record<string, unknown>;

    expect(out['Url']).toBe(`jdbc://${SSM_EXPR}:pw@host`);
  });

  it('MIXED POSITIONS: a needle inside AND outside a span redacts only the outside one', () => {
    const out = redactSecretsForState(
      { Url: `appdb-${SM_TOKEN}-appdb` },
      ssmSecrets()
    ) as Record<string, unknown>;

    expect(out['Url']).toBe(`${SSM_EXPR}-${SM_TOKEN}-${SSM_EXPR}`);
  });

  it('COEXTENSIVE: a token-shaped PLAINTEXT span is STILL redacted (issue #1917)', () => {
    const secrets: RecordedSecretValues = new Map([
      [TOKEN_SHAPED_PLAINTEXT, TOKEN_SHAPED_EXPR],
    ]);
    const out = redactSecretsForState(
      { Url: `dsn=${TOKEN_SHAPED_PLAINTEXT};timeout=30` },
      secrets
    ) as Record<string, unknown>;

    expect(out['Url']).toBe(`dsn=${TOKEN_SHAPED_EXPR};timeout=30`);
    expect(JSON.stringify(out)).not.toContain(TOKEN_SHAPED_PLAINTEXT);
  });

  it('COEXTENSIVE + INSIDE on one leaf: replaces the recorded span, keeps the other', () => {
    const secrets: RecordedSecretValues = new Map([
      [TOKEN_SHAPED_PLAINTEXT, TOKEN_SHAPED_EXPR],
    ]);
    const out = redactSecretsForState(
      { Url: `${TOKEN_SHAPED_PLAINTEXT}|${SM_TOKEN}` },
      secrets
    ) as Record<string, unknown>;

    expect(out['Url']).toBe(`${TOKEN_SHAPED_EXPR}|${SM_TOKEN}`);
  });

  it('leaves a WHOLE-token leaf verbatim, which is the degenerate case of the rule', () => {
    const out = redactSecretsForState({ Url: SM_TOKEN }, ssmSecrets()) as Record<string, unknown>;

    expect(out['Url']).toBe(SM_TOKEN);
  });

  it('STRADDLING: a plaintext CROSSING a span boundary is redacted, not kept', () => {
    const out = redactSecretsForState(
      { Url: `jdbc://user:${STRADDLING_PLAINTEXT}@host` },
      new Map([[STRADDLING_PLAINTEXT, STRADDLING_EXPR]])
    ) as Record<string, unknown>;

    expect(out['Url']).toBe(`jdbc://user:${STRADDLING_EXPR}@host`);
    expect(JSON.stringify(out)).not.toContain(STRADDLING_PLAINTEXT);
  });

  it('CONTAINING: a plaintext that embeds a WHOLE span plus a tail is redacted', () => {
    const out = redactSecretsForState(
      { Url: `x${CONTAINING_PLAINTEXT}y` },
      new Map([[CONTAINING_PLAINTEXT, STRADDLING_EXPR]])
    ) as Record<string, unknown>;

    expect(out['Url']).toBe(`x${STRADDLING_EXPR}y`);
  });

  it('PRECEDENCE: a straddling needle is a CANDIDATE again, so a later short one never wins', () => {
    const long = STRADDLING_PLAINTEXT;
    const short = 'tail@ho';
    const out = redactSecretsForState(
      { Url: `jdbc://user:${long}@host` },
      new Map([
        [long, '{{resolve:secretsmanager:LONG:SecretString:p}}'],
        [short, '{{resolve:secretsmanager:SHORT:SecretString:p}}'],
      ])
    ) as Record<string, unknown>;

    // The two needles overlap (`tail`), so the whole leaf is masked.
    expect(out['Url']).toBe(SECRET_MASK);
    expect(JSON.stringify(out)).not.toContain('SHORT');
  });

  it('OVERLAP at different offsets masks the leaf WHOLE (go-to-k/cdkd#4986)', () => {
    const out = redactSecretsForState(
      { Url: 'zzABCDEFzz' },
      new Map([
        ['ABCD', '{{resolve:secretsmanager:EARLY:SecretString:p}}'],
        ['BCDEF', '{{resolve:secretsmanager:LONGER:SecretString:p}}'],
      ])
    ) as Record<string, unknown>;

    expect(out['Url']).toBe(SECRET_MASK);
  });

  it('RESIDUAL: an UNTERMINATED `{{resolve:` opener is not a span, so a needle after it is replaced', () => {
    const out = redactSecretsForState({ Url: 'foo{{resolve:appdb' }, ssmSecrets()) as Record<
      string,
      unknown
    >;

    expect(out['Url']).toBe(`foo{{resolve:${SSM_EXPR}`);
  });

  it('RESIDUAL: a stray opener plus ANY later `}}` forms a span that KEEPS the needle', () => {
    const expr = '{{resolve:secretsmanager:S:SecretString:pw}}';
    const secrets = new Map([['PASSWORDVALUE', expr]]);
    const unknownService = 'echo {{resolve: ; PASSWORDVALUE ; echo }} done';
    const knownService = 'echo {{resolve:ssm: ; PASSWORDVALUE ; echo }} done';
    const out = redactSecretsForState(
      { Unknown: unknownService, Known: knownService },
      secrets
    ) as Record<string, unknown>;

    expect(out['Unknown']).toBe(`echo {{resolve: ; ${expr} ; echo }} done`);
    expect(out['Known']).toBe(knownService);
  });

  it('RESIDUAL: the same swallowing span keeps a token-shaped plaintext too', () => {
    const expr = '{{resolve:secretsmanager:T:SecretString:pw}}';
    const secrets = new Map([['{{resolve:ssm:/pub/x}}', expr]]);
    const knownService = 'note{{resolve:ssm: see {{resolve:ssm:/pub/x}} ok';
    const out = redactSecretsForState(
      { Unknown: 'note{{resolve: see {{resolve:ssm:/pub/x}} ok', Known: knownService },
      secrets
    ) as Record<string, unknown>;

    expect(out['Unknown']).toBe(`note{{resolve: see ${expr} ok`);
    expect(out['Known']).toBe(knownService);
  });

  it('reaches the walk through `attributes`, which has no source at all', () => {
    const scrubbed = scrubResourceRecord(
      { properties: {}, attributes: { Endpoint: MIXED_LEAF } },
      ssmSecrets()
    );

    expect(scrubbed.attributes!['Endpoint']).toBe(MIXED_LEAF_REDACTED);
  });

  it('reaches the walk through a journal `previousState`-shaped record scrub', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Url: MIXED_LEAF },
        observedProperties: { Extra: MIXED_LEAF },
      },
      ssmSecrets()
    );

    expect(scrubbed.properties['Url']).toBe(MIXED_LEAF_REDACTED);
    expect(scrubbed.observedProperties!['Extra']).toBe(MIXED_LEAF_REDACTED);
  });

  const constants: ReadonlyArray<readonly [string, PathSourceRules]> = [
    ['TEMPLATE_DERIVED_RULES', TEMPLATE_DERIVED_RULES],
    ['TEMPLATE_SOURCED_RULES', TEMPLATE_SOURCED_RULES],
    ['STATE_SOURCED_READBACK_RULES', STATE_SOURCED_READBACK_RULES],
    ['STATE_SOURCED_CROSS_GENERATION_RULES', STATE_SOURCED_CROSS_GENERATION_RULES],
    ['STATE_DERIVED_RULES', STATE_DERIVED_RULES],
  ];

  it('FALLBACK 2 (diverged shape): a scalar bag against an OBJECT source', () => {
    const out = redactSecretsForState(
      { Url: MIXED_LEAF },
      ssmSecrets(),
      { Url: { 'Fn::Join': ['', ['a', 'b']] } },
      TEMPLATE_DERIVED_RULES
    ) as Record<string, unknown>;

    expect(out['Url']).toBe(MIXED_LEAF_REDACTED);
  });

  it('FALLBACK 3 (unpaired array element): an element the source array cannot pair', () => {
    const out = redactSecretsForState(
      { List: [{ Name: 'a', V: MIXED_LEAF }, { Name: 'unpaired', V: MIXED_LEAF }] },
      ssmSecrets(),
      { List: [{ Name: 'a', V: SM_TOKEN }] },
      TEMPLATE_SOURCED_RULES
    ) as Record<string, Array<Record<string, unknown>>>;

    expect(out['List']![1]!['V']).toBe(MIXED_LEAF_REDACTED);
  });

  it('FALLBACK 4 (public-reference leaf): a source token that is not a KNOWN secret', () => {
    const out = redactSecretsForState(
      { Url: MIXED_LEAF },
      ssmSecrets(),
      { Url: '{{resolve:ssm:/public/param}}' },
      TEMPLATE_DERIVED_RULES
    ) as Record<string, unknown>;

    expect(out['Url']).toBe(MIXED_LEAF_REDACTED);
  });

  it.each(constants)('does not bypass the shared walk under %s', (_name, rules) => {
    const out = redactSecretsForState(
      { Url: MIXED_LEAF, Extra: MIXED_LEAF },
      ssmSecrets(),
      { Url: SM_TOKEN },
      rules
    ) as Record<string, unknown>;

    expect(out['Extra']).toBe(MIXED_LEAF_REDACTED);
    expect(out['Extra'] as string).not.toMatch(/\{\{resolve:[^}]*\{\{resolve:/);
  });
});
