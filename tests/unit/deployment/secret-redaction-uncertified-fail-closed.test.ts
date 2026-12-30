import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import {
  scrubResourceRecord,
  clearRecordedSecretExpressions,
  SECRET_MASK,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  STATE_SOURCED_READBACK_RULES,
  STATE_SOURCED_BASELINE_RULES,
  STATE_SOURCED_CROSS_GENERATION_RULES,
  TEMPLATE_SOURCED_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

const EXPR = '{{resolve:secretsmanager:app/db:SecretString:password}}';
const EXPR_2 = '{{resolve:secretsmanager:app/other:SecretString:password}}';
const PLAINTEXT = 'the-real-resolved-secret-value';
const PLAINTEXT_2 = 'the-other-resolved-secret-value';

const readback = (bag: unknown, source: unknown): Record<string, unknown> =>
  redactSecretsForState(
    bag,
    new Map<string, string>(),
    source,
    STATE_SOURCED_BASELINE_RULES
  ) as Record<string, unknown>;

const FRESH = { observed: 'same-generation' } as const;

describe('secret-redaction - the readback walk fails closed (issue #2852)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('an ANCESTOR container reshaped object -> array no longer persists the plaintext', () => {
    const out = readback({ A: [PLAINTEXT] }, { A: { B: EXPR } });

    expect(out).toEqual({ A: [SECRET_MASK] });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
    expect(JSON.stringify(out)).not.toContain(EXPR);
  });

  it('an ANCESTOR that gained a WRAPPER level no longer persists the plaintext', () => {
    const out = readback({ A: { B: { C: PLAINTEXT } } }, { A: { B: EXPR } });

    expect(out).toEqual({ A: { B: { C: SECRET_MASK } } });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('a scalar source leaf promoted to a CONTAINER no longer persists the plaintext', () => {
    const out = readback({ A: { Nested: PLAINTEXT } }, { A: EXPR });

    expect(out).toEqual({ A: { Nested: SECRET_MASK } });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('an identity key AWS CASE-normalised no longer persists its element in the clear', () => {
    const out = readback(
      { Env: [{ Name: 'DB', Value: PLAINTEXT }] },
      { Env: [{ Name: 'db', Value: EXPR }] }
    );

    expect(out).toEqual({ Env: [{ Name: SECRET_MASK, Value: SECRET_MASK }] });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
    expect(JSON.stringify(out)).not.toContain(EXPR);
  });

  it('an identity key AWS expanded to an ARN no longer persists its element in the clear', () => {
    const out = readback(
      { I: [{ Name: 'arn:aws:x:::A', Value: PLAINTEXT }] },
      { I: [{ Name: 'A', Value: EXPR }] }
    );

    expect(out).toEqual({ I: [{ Name: SECRET_MASK, Value: SECRET_MASK }] });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('an unkeyed array whose sibling literal AWS normalised no longer persists the plaintext', () => {
    const out = readback({ I: [PLAINTEXT, 'US-EAST-1'] }, { I: [EXPR, 'us-east-1'] });

    expect(out).toEqual({ I: [SECRET_MASK, SECRET_MASK] });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('two LOOKALIKE reference elements no longer persist either plaintext', () => {
    const out = readback(
      { I: [{ V: PLAINTEXT }, { V: PLAINTEXT_2 }] },
      { I: [{ V: EXPR }, { V: EXPR_2 }] }
    );

    expect(out).toEqual({ I: [{ V: SECRET_MASK }, { V: SECRET_MASK }] });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT_2);
  });

  it('a single bare-token element is as certain as a scalar member, and never persists the plaintext', () => {
    const out = readback({ I: [PLAINTEXT] }, { I: [EXPR] });

    expect(out).toEqual({ I: [EXPR] });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('a RAW intrinsic source object against a STRING readback masks it (issue #2846)', () => {
    const source = { Url: { 'Fn::Join': ['', ['postgres://u:', EXPR, '@h']] } };
    const out = readback({ Url: `postgres://u:${PLAINTEXT}@h` }, source);

    expect(out).toEqual({ Url: SECRET_MASK });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
    expect(out['Url']).not.toEqual(source['Url']);
  });

  it('is IDEMPOTENT — a second pass over its own output moves nothing', () => {
    const source = { A: { B: EXPR } };
    const once = readback({ A: [PLAINTEXT] }, source);
    const twice = readback(once, source);

    expect(twice).toEqual(once);
  });
});

describe('secret-redaction - what the refusal must NOT take (issue #2852)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('leaves an ordinary readback untouched, extra AWS keys included', () => {
    const bag = { Runtime: 'nodejs22.x', LastModified: '2020-01-01', Tags: [{ Key: 'a' }] };
    const out = readback(bag, { Runtime: 'nodejs22.x' });

    expect(out).toEqual(bag);
  });

  it('does NOT mask an extra readback KEY beside a paired source key', () => {
    // `Copy` deliberately holds a second secret: it pins a known-open leak that a harmless value
    // would hide.
    const out = readback({ pw: PLAINTEXT, Copy: PLAINTEXT_2 }, { pw: EXPR });

    expect(out).toEqual({ pw: EXPR, Copy: PLAINTEXT_2 });
    expect(JSON.stringify(out)).toContain(PLAINTEXT_2);
  });

  it('does NOT mask an AWS-ADDED array element when every source reference paired', () => {
    const out = readback(
      {
        Env: [
          { Name: 'db', Value: PLAINTEXT },
          { Name: 'aws-added', Value: 'ordinary' },
        ],
      },
      { Env: [{ Name: 'db', Value: EXPR }] }
    );

    expect(out).toEqual({
      Env: [
        { Name: 'db', Value: EXPR },
        { Name: 'aws-added', Value: 'ordinary' },
      ],
    });
  });

  it('keeps a WHOLE-TOKEN leaf the source does not spell, rather than masking over it', () => {
    // The bag token must differ from the source token, or `sourceLiterals` spares the leaf and the
    // token arm never runs.
    const deployed = '{{resolve:secretsmanager:app/db:SecretString:password::AWSPREVIOUS}}';
    const out = readback({ A: { B: deployed } }, { A: EXPR });

    expect(out).toEqual({ A: { B: deployed } });
  });

  it('MASKS a whole token of a service cdkd does not resolve, which no deploy persists (issue #2743)', () => {
    const bogus = `{{resolve:${PLAINTEXT}}}`;
    const out = readback({ A: { B: bogus } }, { A: EXPR });

    expect(out).toEqual({ A: { B: SECRET_MASK } });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('MASKS a leaf that merely CONTAINS a token, which is not an expression', () => {
    const embedded = `postgres://admin:${PLAINTEXT}@{{resolve:ssm-secure:/db/host}}`;
    const out = readback({ A: { B: embedded } }, { A: EXPR });

    expect(out).toEqual({ A: { B: SECRET_MASK } });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('does not mask an EMPTY string, which no resolved secret can be', () => {
    const out = readback({ A: { Name: '', Pw: PLAINTEXT } }, { A: EXPR });

    expect(out).toEqual({ A: { Name: '', Pw: SECRET_MASK } });
  });

  it('MASKS a Uint8Array rather than descending or keeping it', () => {
    const blob = new Uint8Array([1, 2, 3]);
    const out = readback({ A: blob }, { A: EXPR });

    expect(out['A']).toBe(SECRET_MASK);
  });

  it('returns a CYCLIC readback instead of throwing', () => {
    const cyclic: Record<string, unknown> = { Pw: PLAINTEXT };
    cyclic['self'] = cyclic;
    const out = readback({ A: cyclic }, { A: EXPR });

    const a = out['A'] as Record<string, unknown>;
    expect(a['Pw']).toBe(SECRET_MASK);
    expect(a['self']).toBe(a);
    expect((a['self'] as Record<string, unknown>)['Pw']).toBe(SECRET_MASK);
  });

  it('does not mask a NON-STRING leaf, which cannot be a resolved secret', () => {
    const out = readback({ A: { Port: 5432, On: true, None: null } }, { A: EXPR });

    expect(out).toEqual({ A: { Port: 5432, On: true, None: null } });
  });

  it('is INERT unless the CALLER declared its bag is a drift baseline', () => {
    const bag = { I: [PLAINTEXT, 'US-EAST-1'] };
    const source = { I: [EXPR, 'us-east-1'] };

    expect(
      redactSecretsForState(bag, new Map(), source, STATE_SOURCED_READBACK_RULES)
    ).toEqual(bag);
    expect(redactSecretsForState(bag, new Map(), source, STATE_SOURCED_BASELINE_RULES)).toEqual({
      I: [SECRET_MASK, SECRET_MASK],
    });
  });

  it('masks a SHARED node at every position it occupies, not just the first', () => {
    const shared = { Pw: PLAINTEXT };
    const out = readback({ A: [shared, shared] }, { A: EXPR });

    expect(out).toEqual({ A: [{ Pw: SECRET_MASK }, { Pw: SECRET_MASK }] });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('masks a SHARED node reached through two different KEYS', () => {
    const shared = { Pw: PLAINTEXT };
    const out = readback({ A: { P: shared, Q: shared } }, { A: EXPR });

    expect(out).toEqual({ A: { P: { Pw: SECRET_MASK }, Q: { Pw: SECRET_MASK } } });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('honours the DESTINATION bound in the KEYED-array arm as well', () => {
    const bag = { Env: [{ Name: 'DB', Value: PLAINTEXT }] };
    const source = { Env: [{ Name: 'db', Value: EXPR }] };

    expect(redactSecretsForState(bag, new Map(), source, STATE_SOURCED_READBACK_RULES)).toEqual(
      bag
    );
    expect(redactSecretsForState(bag, new Map(), source, STATE_SOURCED_BASELINE_RULES)).toEqual({
      Env: [{ Name: SECRET_MASK, Value: SECRET_MASK }],
    });
  });

  it('threads failClosed through a PAIRED keyed element into a refused position', () => {
    const out = readback(
      { Env: [{ Name: 'db', Value: { Nested: PLAINTEXT } }] },
      { Env: [{ Name: 'db', Value: EXPR }] }
    );

    expect(out).toEqual({ Env: [{ Name: 'db', Value: { Nested: SECRET_MASK } }] });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('is INERT on the rules the readback gate excludes', () => {
    const bag = { A: [PLAINTEXT] };
    const source = { A: { B: EXPR } };

    expect(
      redactSecretsForState(bag, new Map(), source, STATE_SOURCED_CROSS_GENERATION_RULES)
    ).toEqual(bag);
    expect(redactSecretsForState(bag, new Map(), source, TEMPLATE_SOURCED_RULES)).toEqual(bag);
  });
});

describe('secret-redaction - a derived needle still outranks the mask (issue #2012 kept)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('writes the EXPRESSION, not the mask, where a certified sibling named the plaintext', () => {
    const out = readback({ Primary: PLAINTEXT, Copy: PLAINTEXT }, { Primary: EXPR, Copy: { I: EXPR } });

    expect(out).toEqual({ Primary: EXPR, Copy: EXPR });
    expect(JSON.stringify(out)).not.toContain(SECRET_MASK);
  });

  it('KEEPS the mask when the scan rewrote only PART of a refused leaf', () => {
    // `User` is a certified whole-token position, so it teaches the needle that partially rewrites
    // `Url`.
    const userExpr = '{{resolve:secretsmanager:app/db:SecretString:username}}';
    const out = readback(
      { User: 'appuser', Url: `postgres://appuser:${PLAINTEXT}@h` },
      { User: userExpr, Url: { 'Fn::Join': ['', ['postgres://', userExpr, ':', EXPR, '@h']] } }
    );

    expect(out['User']).toBe(userExpr);
    expect(out['Url']).toBe(SECRET_MASK);
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('KEEPS the mask on a partial rewrite inside an unkeyed ARRAY too', () => {
    const userExpr = '{{resolve:secretsmanager:app/db:SecretString:username}}';
    const out = readback(
      { User: 'appuser', Args: [`--dsn=postgres://appuser:${PLAINTEXT}@h`, 'US-EAST-1'] },
      { User: userExpr, Args: [{ 'Fn::Join': ['', ['--dsn=', EXPR]] }, 'us-east-1'] }
    );

    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('MASKS a BINARY leaf under a refused position, whose bytes are the secret', () => {
    const binary = Buffer.from('binary-secret-value');
    const out = readback(
      { Secret: [{ SecretBinary: binary, SecretString: PLAINTEXT }] },
      { Secret: { SecretBinary: EXPR, SecretString: EXPR } }
    );

    expect(out).toEqual({ Secret: [{ SecretBinary: SECRET_MASK, SecretString: SECRET_MASK }] });
    expect(JSON.stringify(out)).not.toContain('binary-secret-value');
    expect(JSON.stringify(out)).not.toContain('"data"');
  });

  it('falls back to the mask where the needles have nothing to say', () => {
    const out = readback(
      { Primary: PLAINTEXT, Copy: PLAINTEXT_2 },
      { Primary: EXPR, Copy: { I: EXPR } }
    );

    expect(out).toEqual({ Primary: EXPR, Copy: SECRET_MASK });
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT_2);
  });
});

describe('secret-redaction - the readback walk keeps a Date intact (issue #2869)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('returns a Date BY IDENTITY instead of rebuilding it as {}', () => {
    const when = new Date('2020-01-01T00:00:00Z');
    const out = readback({ Schedule: when }, { Schedule: { Cron: EXPR } });

    expect(out['Schedule']).toBe(when);
    expect(out['Schedule']).not.toEqual({});
  });

  it('keeps a Date nested INSIDE a refused subtree', () => {
    const when = new Date('2021-06-01T00:00:00Z');
    const out = readback({ A: { At: when, Pw: PLAINTEXT } }, { A: EXPR });

    expect((out['A'] as Record<string, unknown>)['At']).toBe(when);
    expect((out['A'] as Record<string, unknown>)['Pw']).toBe(SECRET_MASK);
  });

  it('keeps a Date when the DERIVED-needle merge is live, not just when it is skipped', () => {
    const when = new Date('2022-03-04T00:00:00Z');
    const out = readback(
      { Primary: PLAINTEXT, Schedule: when },
      { Primary: EXPR, Schedule: { Cron: EXPR } }
    );

    expect(out['Primary']).toBe(EXPR);
    expect(out['Schedule']).toBe(when);
  });
});

describe('secret-redaction - fail-closed through scrubResourceRecord', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('reaches the refusal through the call the deploy persist path actually makes', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Url: { 'Fn::Join': ['', ['postgres://u:', EXPR, '@h']] } },
        observedProperties: { Url: `postgres://u:${PLAINTEXT}@h` },
      },
      new Map<string, string>(),
      undefined,
      undefined,
      FRESH
    );

    expect(scrubbed.observedProperties).toEqual({ Url: SECRET_MASK });
    expect(JSON.stringify(scrubbed)).not.toContain(PLAINTEXT);
  });

  it('does NOT mask a PRIOR-generation observed bag it is re-writing unchanged', () => {
    const priorGeneration = { I: [PLAINTEXT, 'US-EAST-1'] };
    const scrubbed = scrubResourceRecord(
      { properties: { I: [EXPR, 'us-east-1'] }, observedProperties: priorGeneration },
      new Map<string, string>()
    );

    expect(scrubbed.observedProperties).toEqual({ I: [PLAINTEXT, 'US-EAST-1'] });
    expect(JSON.stringify(scrubbed)).not.toContain(SECRET_MASK);
  });

  it('the claim is the ONLY difference between the two verdicts', () => {
    const bag = () => ({ I: [PLAINTEXT, 'US-EAST-1'] });
    const record = (observedProperties: Record<string, unknown>) => ({
      properties: { I: [EXPR, 'us-east-1'] },
      observedProperties,
    });

    const fresh = scrubResourceRecord(
      record(bag()),
      new Map<string, string>(),
      undefined,
      undefined,
      FRESH
    );
    expect(fresh.observedProperties).toEqual({ I: [SECRET_MASK, SECRET_MASK] });

    const carried = scrubResourceRecord(record(bag()), new Map<string, string>());
    expect(carried.observedProperties).toEqual({ I: [PLAINTEXT, 'US-EAST-1'] });
  });

  it('does NOT fail closed for a scrubResourceRecord caller that HAS a secrets map', () => {
    const record = {
      properties: { I: [EXPR, 'us-east-1'] },
      observedProperties: { I: [PLAINTEXT, 'US-EAST-1'] },
    };

    const withMap = scrubResourceRecord(
      record,
      new Map([[PLAINTEXT_2, EXPR_2]]),
      undefined,
      undefined,
      FRESH
    );
    expect(withMap.observedProperties).toEqual({ I: [PLAINTEXT, 'US-EAST-1'] });

    const withoutMap = scrubResourceRecord(
      record,
      new Map<string, string>(),
      undefined,
      undefined,
      FRESH
    );
    expect(withoutMap.observedProperties).toEqual({ I: [SECRET_MASK, SECRET_MASK] });
  });

  it('a KEY-RENAMING readback inside a refused subtree is masked too', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Config: { Password: EXPR } },
        observedProperties: { Config: [{ Secret: PLAINTEXT }] },
      },
      new Map<string, string>(),
      undefined,
      undefined,
      FRESH
    );

    expect(scrubbed.observedProperties).toEqual({ Config: [{ Secret: SECRET_MASK }] });
    expect(JSON.stringify(scrubbed)).not.toContain(PLAINTEXT);
  });
});
