import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import {
  recordSecretExpression,
  scrubResourceRecord,
  clearRecordedSecretExpressions,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  STATE_SOURCED_READBACK_RULES,
  STATE_SOURCED_CROSS_GENERATION_RULES,
  TEMPLATE_SOURCED_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

const EXPR = '{{resolve:secretsmanager:app/db:SecretString:password}}';
const EXPR_B = '{{resolve:secretsmanager:app/other:SecretString:password}}';
const PLAINTEXT = 'the-real-resolved-secret-value';
const SECURE_SSM = '{{resolve:ssm:/app/secure-token}}';
const PUBLIC_SSM = '{{resolve:ssm:/app/public-host}}';

const readback = (bag: unknown, source: unknown): Record<string, unknown> =>
  redactSecretsForState(
    bag,
    new Map<string, string>(),
    source,
    STATE_SOURCED_READBACK_RULES
  ) as Record<string, unknown>;

describe('secret-redaction - derived needles (issue #2012)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('learns from a certified KEY and reaches a key the source does not carry', () => {
    const out = readback({ Password: PLAINTEXT, MasterPassword: PLAINTEXT }, { Password: EXPR });

    expect(out).toEqual({ Password: EXPR, MasterPassword: EXPR });
  });

  it('learns from a certified ELEMENT and reaches an UNPAIRED sibling', () => {
    const out = readback(
      {
        Environment: [
          { Name: 'DB', Value: PLAINTEXT },
          { Name: 'DB_COPY', Value: PLAINTEXT },
        ],
      },
      { Environment: [{ Name: 'DB', Value: EXPR }] }
    );

    expect(out['Environment']).toEqual([
      { Name: 'DB', Value: EXPR },
      { Name: 'DB_COPY', Value: EXPR },
    ]);
  });

  it('reaches a plaintext EMBEDDED in an unpaired leaf, not only a whole-value one', () => {
    const out = readback(
      { Password: PLAINTEXT, StatusReason: `value ${PLAINTEXT} was rejected` },
      { Password: EXPR }
    );

    expect(out['StatusReason']).toBe(`value ${EXPR} was rejected`);
  });

  it('learns from a MIXED leaf, which is the DOMINANT CDK shape', () => {
    const out = readback(
      { Url: `postgres://u:${PLAINTEXT}@h`, AwsAdded: PLAINTEXT },
      { Url: `postgres://u:${EXPR}@h` }
    );

    expect(out['Url']).toBe(`postgres://u:${EXPR}@h`);
    expect(out['AwsAdded']).toBe(EXPR);
  });

  it('refuses to extract from a mixed leaf whose surrounding text AWS NORMALISED', () => {
    const out = readback(
      { Url: `POSTGRES://U:${PLAINTEXT}@H`, AwsAdded: PLAINTEXT },
      { Url: `postgres://u:${EXPR}@h` }
    );

    expect(out['Url']).toBe(`postgres://u:${EXPR}@h`);
    expect(out['AwsAdded']).toBe(PLAINTEXT);
  });

  it('refuses to extract when only the PREFIX fails to match', () => {
    // The bag prefix must be shorter than the source's, so a misaligned slice is a substring of
    // the plaintext; otherwise this passes unguarded.
    const out = readback(
      { Url: `xy:${PLAINTEXT}@h`, AwsAdded: PLAINTEXT },
      { Url: `postgres://u:${EXPR}@h` }
    );

    expect(out['Url']).toBe(`postgres://u:${EXPR}@h`);
    expect(out['AwsAdded'], 'a misaligned slice must not become a needle').toBe(PLAINTEXT);
  });

  it('refuses to extract when only the SUFFIX fails to match', () => {
    // The bag suffix must be shorter than the source's, so a misaligned slice is a substring of
    // the plaintext; otherwise this passes unguarded.
    const out = readback(
      { Url: `postgres://u:${PLAINTEXT}@h`, AwsAdded: PLAINTEXT },
      { Url: `postgres://u:${EXPR}@host` }
    );

    expect(out['Url']).toBe(`postgres://u:${EXPR}@host`);
    expect(out['AwsAdded'], 'a misaligned slice must not become a needle').toBe(PLAINTEXT);
  });

  it('refuses to extract from a leaf carrying TWO references, CONSERVATIVELY', () => {
    // The second reference must survive literally in the readback; with two resolved ones the
    // frame check refuses anyway.
    const unresolvable = '{{resolve:ssm-secure:/app/token}}';
    const out = readback(
      { Url: `a${PLAINTEXT}b${unresolvable}c`, AwsAdded: PLAINTEXT },
      { Url: `a${EXPR}b${unresolvable}c` }
    );

    expect(out['AwsAdded']).toBe(PLAINTEXT);
  });

  it('slices correctly when the secret itself repeats the leaf SUFFIX', () => {
    const secret = 'abc@h';
    const out = readback(
      { Url: `postgres://u:${secret}@h`, AwsAdded: secret },
      { Url: `postgres://u:${EXPR}@h` }
    );

    expect(out['AwsAdded']).toBe(EXPR);
  });

  it('does NOT learn from a LOOK-ALIKE spelling that names no secret service', () => {
    const odd = '{{resolve:notaservice:/x}}';
    const out = readback({ DB: 'ordinary-live-value', LEVEL: 'ordinary-live-value' }, { DB: odd });

    expect(out['LEVEL']).toBe('ordinary-live-value');
  });

  it('DOES learn from a plain ssm token with no verdict either way', () => {
    const out = readback({ Token: 'decrypted-token-value', Copy: 'decrypted-token-value' }, {
      Token: SECURE_SSM,
    });

    expect(out['Copy']).toBe(SECURE_SSM);
  });

  it('does NOT learn a sub-floor plaintext, which would rewrite unrelated leaves', () => {
    const out = readback({ Flag: 'ok', Level: 'ok' }, { Flag: EXPR });

    expect(out['Flag']).toBe(EXPR);
    expect(out['Level']).toBe('ok');
  });

  it('POISONS a plaintext learned twice under DIFFERENT expressions', () => {
    const out = readback(
      { A: PLAINTEXT, B: PLAINTEXT, Copy: PLAINTEXT },
      { A: EXPR, B: EXPR_B }
    );

    expect(out['A']).toBe(EXPR);
    expect(out['B']).toBe(EXPR_B);
    expect(out['Copy']).toBe(PLAINTEXT);
  });

  it('does NOT learn from an already-redacted record (bag leaf IS a token)', () => {
    const out = readback({ Password: EXPR, Other: EXPR }, { Password: EXPR });

    expect(out).toEqual({ Password: EXPR, Other: EXPR });
  });

  it('does NOT rewrite one persisted EXPRESSION into another (the #1917 class)', () => {
    const out = readback({ Password: EXPR_B, Other: EXPR_B }, { Password: EXPR });

    expect(out['Password']).toBe(EXPR);
    expect(out['Other']).toBe(EXPR_B);
  });

  it('does NOT derive needles when a REAL secrets map is present', () => {
    const secrets = new Map<string, string>([['an-unrelated-secret', EXPR_B]]);
    const out = redactSecretsForState(
      { Password: PLAINTEXT, MasterPassword: PLAINTEXT },
      secrets,
      { Password: EXPR },
      STATE_SOURCED_READBACK_RULES
    ) as Record<string, unknown>;

    expect(out['Password']).toBe(EXPR);
    expect(out['MasterPassword']).toBe(PLAINTEXT);
  });

  it('does NOT derive needles on `cdkd scrub`s CROSS-GENERATION observed walk', () => {
    const out = redactSecretsForState(
      { Password: PLAINTEXT, MasterPassword: PLAINTEXT },
      new Map<string, string>(),
      { Password: EXPR },
      STATE_SOURCED_CROSS_GENERATION_RULES
    ) as Record<string, unknown>;

    expect(out['MasterPassword']).toBe(PLAINTEXT);
  });

  it('does NOT derive needles from a TEMPLATE source', () => {
    const out = redactSecretsForState(
      { Password: PLAINTEXT, MasterPassword: PLAINTEXT },
      new Map<string, string>(),
      { Password: EXPR },
      TEMPLATE_SOURCED_RULES
    ) as Record<string, unknown>;

    expect(out['MasterPassword']).toBe(PLAINTEXT);
  });

  it('applies through scrubResourceRecord, the call the commands actually make', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Env: { Password: EXPR } },
        observedProperties: { Env: { Password: PLAINTEXT, Mirror: PLAINTEXT } },
      },
      new Map<string, string>()
    );

    expect(scrubbed.observedProperties!['Env']).toEqual({ Password: EXPR, Mirror: EXPR });
    expect(JSON.stringify(scrubbed)).not.toContain(PLAINTEXT);
  });

  it('propagates a NO-VERDICT ssm needle by VALUE once its own source carries the expression', () => {
    const out = readback(
      { Url: 'pre-public-host-post', Plain: 'public-host' },
      { Url: `pre-${PUBLIC_SSM}-post`, Plain: 'public-host' }
    );

    expect(out['Url']).toBe(`pre-${PUBLIC_SSM}-post`);
    expect(out['Plain']).toBe(PUBLIC_SSM);
  });

  it('keeps a readback `Date` a Date instead of rebuilding it as an empty object', () => {
    const lastModified = new Date('2026-01-01T00:00:00Z');
    const out = readback(
      { Password: PLAINTEXT, Copy: PLAINTEXT, LastModified: lastModified },
      { Password: EXPR }
    );

    expect(out['Copy']).toBe(EXPR);
    expect(out['LastModified']).toBe(lastModified);
    expect(out['LastModified']).toBeInstanceOf(Date);
  });

  it('keeps a `Date` inside an ARRAY element too, which reaches the leaf by another route', () => {
    const stamped = new Date('2026-01-01T00:00:00Z');
    const out = readback(
      {
        Entries: [{ Name: 'DB', Value: PLAINTEXT, LastUpdated: stamped }],
        Copy: PLAINTEXT,
      },
      { Entries: [{ Name: 'DB', Value: EXPR }] }
    );

    const entry = (out['Entries'] as Array<Record<string, unknown>>)[0]!;
    expect(entry['Value']).toBe(EXPR);
    expect(entry['LastUpdated']).toBe(stamped);
    expect(entry['LastUpdated']).toBeInstanceOf(Date);
    expect(out['Copy']).toBe(EXPR);
  });

  it('does NOT rewrite a LITERAL inside a leaf the position pass took from SOURCE', () => {
    const userExpr = '{{resolve:ssm:/app/db-user}}';
    const urlSource = `postgres://appuser:${EXPR}@db.internal/app`;
    const out = readback(
      {
        Environment: {
          DB_USER: 'appuser',
          DB_URL: 'postgres://appuser:hunter2secret@db.internal/app',
        },
      },
      { Environment: { DB_USER: userExpr, DB_URL: urlSource } }
    );

    const env = out['Environment'] as Record<string, unknown>;
    expect(env['DB_USER']).toBe(userExpr);
    expect(env['DB_URL']).toBe(urlSource);
    expect(JSON.stringify(out)).not.toContain('hunter2secret');
  });

  it('does NOT let a DERIVED map be read as evidence that a pass resolved this bag', () => {
    // The frame must not match the source, or the needle produces the source form anyway and hides
    // the refusal pass's answer.
    const normalisedFrame = 'PRE-decrypted-secure-value-POST';
    const out = readback(
      { Password: PLAINTEXT, Url: normalisedFrame },
      { Password: EXPR, Url: `pre-${SECURE_SSM}-post` }
    );

    expect(out['Url']).toBe(`pre-${SECURE_SSM}-post`);
    expect(JSON.stringify(out)).not.toContain('decrypted-secure-value');
  });

  it('does NOT let an INFERRED needle rewrite a SUBSTRING of an unrelated leaf', () => {
    const envExpr = '{{resolve:ssm:/app/env}}';
    const out = readback(
      { Env: 'production', Bucket: 'my-production-logs', Copy: 'production' },
      { Env: envExpr }
    );

    expect(out['Env']).toBe(envExpr);
    expect(out['Copy']).toBe(envExpr);
    expect(out['Bucket']).toBe('my-production-logs');
  });

  it('DOES let a CERTAIN needle rewrite a substring, because the spelling settles it', () => {
    const out = readback(
      { Pw: PLAINTEXT, Args: [`--pw=${PLAINTEXT}`] },
      { Pw: EXPR }
    );

    expect(out['Pw']).toBe(EXPR);
    expect((out['Args'] as string[])[0]).toBe(`--pw=${EXPR}`);
  });

  it('does NOT let an INFERRED needle overwrite a CERTAIN needle\'s rewrite', () => {
    const envExpr = '{{resolve:ssm:/app/env}}';
    const secret = 'abcd';
    const out = readback(
      { Sec: secret, Env: `xx${secret}xx`, Copy: `xx${secret}xx` },
      { Sec: EXPR, Env: envExpr }
    );

    expect(out['Sec']).toBe(EXPR);
    expect(out['Copy']).toBe(`xx${EXPR}xx`);
    expect(JSON.stringify(out)).not.toContain(`xx${secret}xx`);
  });

  it('does NOT let a RECORDED verdict promote a bare ssm token to CERTAIN', () => {
    recordSecretExpression('{{resolve:ssm:/app/env}}');

    const out = readback(
      { Env: 'production', Bucket: 'my-production-logs', Copy: 'production' },
      { Env: '{{resolve:ssm:/app/env}}' }
    );

    expect(out['Copy']).toBe('{{resolve:ssm:/app/env}}');
    expect(out['Bucket']).toBe('my-production-logs');
  });

  it('treats `ssm-secure` as CERTAIN, not inferred, so it keeps substring reach', () => {
    const secureExpr = '{{resolve:ssm-secure:/app/db-password}}';
    const out = readback(
      { Tok: 'cfn-resolved-plain', Frame: 'pre-cfn-resolved-plain-post' },
      { Tok: secureExpr }
    );

    expect(out['Tok']).toBe(secureExpr);
    expect(out['Frame']).toBe(`pre-${secureExpr}-post`);
  });

  it('keeps a WHOLE-TOKEN position\'s expression when its plaintext was POISONED', () => {
    // `Real`/`RealCopy` are load-bearing: with no needle at all the merge never runs.
    const cur = '{{resolve:secretsmanager:app/db:SecretString:pw:AWSCURRENT}}';
    const prev = '{{resolve:secretsmanager:app/db:SecretString:pw:AWSPREVIOUS}}';
    const shared = 'not-yet-rotated-shared-value';

    const out = readback(
      { Real: PLAINTEXT, RealCopy: PLAINTEXT, Cur: shared, Prev: shared },
      { Real: EXPR, Cur: cur, Prev: prev }
    );

    expect(out['RealCopy']).toBe(EXPR);
    expect(out['Cur']).toBe(cur);
    expect(out['Prev']).toBe(prev);
    expect(JSON.stringify(out)).not.toContain(shared);
  });

  it('does NOT rewrite a leaf the pass DECIDED in favour of the value already there', () => {
    const userExpr = '{{resolve:ssm:/app/db-user}}';
    const pwExpr = '{{resolve:ssm-secure:/app/db-pw}}';
    const conn = `postgres://appuser:${pwExpr}@db.internal:5432/app`;
    const out = readback({ DB_USER: 'appuser', DB_URL: conn }, { DB_USER: userExpr, DB_URL: conn });

    expect(out['DB_USER']).toBe(userExpr);
    expect(out['DB_URL']).toBe(conn);
  });

  it('does NOT un-certify a pairing whose ANCHOR embeds a learned plaintext', () => {
    // The frame literal embeds the learned plaintext on purpose: scanning before positioning would
    // break the array anchors.
    const ANCHOR_SECRET = 'SECRETVALUE123';
    const ANCHOR_EXPR = '{{resolve:secretsmanager:app/anchor:SecretString:value}}';
    const USER_EXPR = '{{resolve:secretsmanager:app/db:SecretString:username}}';
    const connectionSource = `postgres://${USER_EXPR}:${EXPR}@h/db`;
    const frame = `frame-${ANCHOR_SECRET}-x`;

    const out = readback(
      {
        Token: ANCHOR_SECRET,
        Args: [frame, 'postgres://admin:hunter2secret@h/db', '--flag'],
      },
      { Token: ANCHOR_EXPR, Args: [frame, connectionSource, '--flag'] }
    );

    const args = out['Args'] as string[];
    expect(args[1]).toBe(connectionSource);
    expect(args[0]).toBe(`frame-${ANCHOR_EXPR}-x`);
    expect(args[2]).toBe('--flag');
    expect(out['Token']).toBe(ANCHOR_EXPR);
    expect(JSON.stringify(out)).not.toContain('hunter2secret');
    expect(JSON.stringify(out)).not.toContain(ANCHOR_SECRET);
  });

  it('keeps a plaintext POISONED once struck, even if a later position re-pairs it', () => {
    const out = readback(
      { A: PLAINTEXT, B: PLAINTEXT, C: PLAINTEXT, Copy: PLAINTEXT },
      { A: EXPR, B: EXPR_B, C: EXPR }
    );

    expect(out['A']).toBe(EXPR);
    expect(out['B']).toBe(EXPR_B);
    expect(out['C']).toBe(EXPR);
    expect(out['Copy']).toBe(PLAINTEXT);
  });

  it('keeps the needle when two certified positions state the SAME pair', () => {
    const out = readback({ A: PLAINTEXT, B: PLAINTEXT, Copy: PLAINTEXT }, { A: EXPR, B: EXPR });

    expect(out['A']).toBe(EXPR);
    expect(out['B']).toBe(EXPR);
    expect(out['Copy']).toBe(EXPR);
  });

  it('seeds a needle from an `ssm-secure` token, which no other prefix covers', () => {
    const secureExpr = '{{resolve:ssm-secure:/app/db-password}}';
    const out = readback(
      { Tok: 'cfn-resolved-plain', Extra: 'cfn-resolved-plain' },
      { Tok: secureExpr }
    );

    expect(out['Tok']).toBe(secureExpr);
    expect(out['Extra']).toBe(secureExpr);
  });

  it('does NOT learn a plaintext slice that is ITSELF a complete token', () => {
    const inner = '{{resolve:secretsmanager:app/inner:SecretString:pw}}';
    const out = readback(
      { Url: `pre-${inner}-post`, Copy: inner },
      { Url: `pre-${EXPR}-post` }
    );

    expect(out['Url']).toBe(`pre-${EXPR}-post`);
    expect(out['Copy']).toBe(inner);
  });
});

