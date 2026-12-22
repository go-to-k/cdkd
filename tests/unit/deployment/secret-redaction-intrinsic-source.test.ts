import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
  resetAccountInfoCache,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { resolveDynamicReferences } from '../../../src/deployment/intrinsic-resolver/dynamic-refs.js';
import {
  recordSecretExpression,
  clearRecordedSecretExpressions,
  intrinsicSkeletonPattern,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  TEMPLATE_SOURCED_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

vi.mock('../../../src/utils/logger.js', () => {
  const noop = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => noop,
  };
  return { getLogger: () => noop };
});

const mockSecretsManagerSend = vi.fn();
const mockSSMSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '111122223333' }) },
    ec2: { send: vi.fn().mockResolvedValue({ AvailabilityZones: [] }) },
    secretsManager: { send: mockSecretsManagerSend },
    ssm: { send: mockSSMSend },
  }),
}));

const SECRET_NAME = 'cdkd-test-dynref-secret-111122223333';
const EXPR_PLAIN = `{{resolve:secretsmanager:${SECRET_NAME}:SecretString:password}}`;
const EXPR_STAGED = `{{resolve:secretsmanager:${SECRET_NAME}:SecretString:password:AWSCURRENT}}`;
const SHARED = 'sh4red-pl4intext-p4ssw0rd';

function joinSource(tail: string): Record<string, unknown> {
  return {
    'Fn::Join': [
      '',
      ['{{resolve:secretsmanager:cdkd-test-dynref-secret-', { Ref: 'AWS::AccountId' }, tail],
    ],
  };
}

const SOURCE_PLAIN = joinSource(':SecretString:password}}');
const SOURCE_STAGED = joinSource(':SecretString:password:AWSCURRENT}}');

function countWildcards(pattern: RegExp): number {
  return (pattern.source.match(/\[\^\}\]\*/g) ?? []).length;
}

describe('secret-redaction - intrinsic (Fn::Join / Fn::Sub) source leaf (issue #1916)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('collapses onto the sibling expression when nothing recorded the candidates', () => {
    const map: RecordedSecretValues = new Map();
    map.set(SHARED, EXPR_PLAIN);
    map.set(SHARED, EXPR_STAGED);
    expect(map.size).toBe(1);

    const redacted = redactSecretsForState(
      { Variables: { SECRET_PASSWORD: SHARED, SECRET_PASSWORD_STAGED: SHARED } },
      map,
      { Variables: { SECRET_PASSWORD: SOURCE_PLAIN, SECRET_PASSWORD_STAGED: SOURCE_STAGED } }
    ) as { Variables: Record<string, string> };

    expect(JSON.stringify(redacted)).not.toContain(SHARED);
    expect(redacted.Variables['SECRET_PASSWORD']).toBe(EXPR_STAGED);
  });

  it('keeps each leaf on ITS OWN expression once every secret expression is recorded', () => {
    recordSecretExpression(EXPR_PLAIN);
    recordSecretExpression(EXPR_STAGED);

    const map: RecordedSecretValues = new Map();
    map.set(SHARED, EXPR_PLAIN);
    map.set(SHARED, EXPR_STAGED);

    const redacted = redactSecretsForState(
      { Variables: { SECRET_PASSWORD: SHARED, SECRET_PASSWORD_STAGED: SHARED } },
      map,
      { Variables: { SECRET_PASSWORD: SOURCE_PLAIN, SECRET_PASSWORD_STAGED: SOURCE_STAGED } }
    ) as { Variables: Record<string, string> };

    expect(redacted.Variables['SECRET_PASSWORD']).toBe(EXPR_PLAIN);
    expect(redacted.Variables['SECRET_PASSWORD_STAGED']).toBe(EXPR_STAGED);
    expect(JSON.stringify(redacted)).not.toContain(SHARED);
  });

  it('positions an Fn::Sub source the same way', () => {
    recordSecretExpression(EXPR_PLAIN);
    recordSecretExpression(EXPR_STAGED);

    const subSource = (tail: string) => ({
      'Fn::Sub': `{{resolve:secretsmanager:cdkd-test-dynref-secret-\${AWS::AccountId}${tail}`,
    });

    const redacted = redactSecretsForState(
      { A: SHARED, B: SHARED },
      new Map([[SHARED, EXPR_STAGED]]),
      {
        A: subSource(':SecretString:password}}'),
        B: subSource(':SecretString:password:AWSCURRENT}}'),
      }
    ) as Record<string, string>;

    expect(redacted['A']).toBe(EXPR_PLAIN);
    expect(redacted['B']).toBe(EXPR_STAGED);
  });

  it('treats an Fn::Sub ${!Literal} escape as literal text, not a substitution', () => {
    const ESCAPED = '{{resolve:secretsmanager:tenant-${Stage}/db:SecretString:password}}';
    const OTHER = '{{resolve:secretsmanager:tenant-prod/db:SecretString:password}}';
    recordSecretExpression(ESCAPED);
    recordSecretExpression(OTHER);

    const redacted = redactSecretsForState(
      { P: SHARED },
      new Map([[SHARED, OTHER]]),
      { P: { 'Fn::Sub': '{{resolve:secretsmanager:tenant-${!Stage}/db:SecretString:password}}' } }
    ) as Record<string, string>;

    expect(redacted['P']).toBe(ESCAPED);
  });

  // SURVIVOR must not match the skeleton and the `Ref` must sit mid-token, or the case passes
  // without the exactly-one rule.
  it('refuses when the skeleton matches MORE THAN ONE candidate', () => {
    const SURVIVOR = '{{resolve:secretsmanager:unrelated-secret:SecretString:password}}';
    recordSecretExpression(EXPR_PLAIN);
    recordSecretExpression(EXPR_STAGED);

    const ambiguous = {
      'Fn::Join': [
        '',
        [
          '{{resolve:secretsmanager:cdkd-test-dynref-secret-',
          { Ref: 'AWS::AccountId' },
          ':SecretString:password',
          { Ref: 'Stage' },
          '}}',
        ],
      ],
    };

    const redacted = redactSecretsForState(
      { P: SHARED },
      new Map([[SHARED, SURVIVOR]]),
      { P: ambiguous }
    ) as Record<string, string>;

    expect(redacted['P']).toBe(SURVIVOR);
  });

  it('refuses when the skeleton matches NO candidate', () => {
    recordSecretExpression(EXPR_PLAIN);

    const unrelated = {
      'Fn::Join': [
        '',
        ['{{resolve:secretsmanager:some-other-secret-', { Ref: 'X' }, ':SecretString:key}}'],
      ],
    };

    const redacted = redactSecretsForState({ P: SHARED }, new Map([[SHARED, EXPR_PLAIN]]), {
      P: unrelated,
    }) as Record<string, string>;

    expect(redacted['P']).toBe(EXPR_PLAIN);
  });

  it('does not let a wildcard swallow a candidate terminator', () => {
    const LOSER = '{{resolve:secretsmanager:pre-1:SecretString:k}}';
    const SURVIVOR = '{{resolve:secretsmanager:other:SecretString:k}}';
    recordSecretExpression(LOSER);

    const openEnded = {
      'Fn::Join': ['', ['{{resolve:secretsmanager:pre-', { Ref: 'Tail' }]],
    };

    const redacted = redactSecretsForState({ P: SHARED }, new Map([[SHARED, SURVIVOR]]), {
      P: openEnded,
    }) as Record<string, string>;

    expect(redacted['P']).toBe(SURVIVOR);
  });

  // Assert on the pattern, never by timing: catastrophic backtracking is synchronous and hangs the
  // vitest worker.
  it.each([
    [
      'Fn::Join with an empty delimiter and consecutive intrinsic parts',
      {
        'Fn::Join': [
          '',
          [
            '{{resolve:secretsmanager:',
            { Ref: 'A' },
            { Ref: 'B' },
            { Ref: 'C' },
            { Ref: 'D' },
            { Ref: 'E' },
            { Ref: 'F' },
            { Ref: 'G' },
            { Ref: 'H' },
            ':SecretString:pw}}',
          ],
        ],
      },
    ],
    [
      'Fn::Sub with adjacent variables',
      { 'Fn::Sub': '{{resolve:secretsmanager:${A}${B}${C}${D}${E}${F}${G}${H}:SecretString:pw}}' },
    ],
  ])('collapses adjacent wildcards for %s', (_label, source) => {
    const pattern = intrinsicSkeletonPattern(source)!;
    expect(countWildcards(pattern)).toBe(1);
    expect(pattern.test('{{resolve:secretsmanager:anything-here:SecretString:pw}}')).toBe(true);
  });

  // Count wildcards rather than compare the source string, which depends on what `escapeRegExp`
  // escapes.
  it('keeps wildcards that a literal separates', () => {
    const pattern = intrinsicSkeletonPattern({
      'Fn::Join': [
        '-',
        ['{{resolve:secretsmanager:', { Ref: 'A' }, { Ref: 'B' }, ':SecretString:pw}}'],
      ],
    })!;
    expect(countWildcards(pattern)).toBe(2);
  });

  it.each([
    [
      'Fn::Join with literal-separated intrinsic parts',
      {
        'Fn::Join': [
          '-',
          ['{{resolve:secretsmanager:', { Ref: 'A' }, { Ref: 'B' }, { Ref: 'C' }, { Ref: 'D' }],
        ],
      },
    ],
    [
      'Fn::Sub with literal-separated variables',
      { 'Fn::Sub': '{{resolve:secretsmanager:${A}x${B}x${C}x${D}:SecretString:pw}}' },
    ],
  ])('refuses a skeleton carrying too many wildcards: %s', (_label, source) => {
    expect(intrinsicSkeletonPattern(source)).toBeUndefined();
  });

  it('still builds a skeleton at the wildcard cap', () => {
    const pattern = intrinsicSkeletonPattern({
      'Fn::Sub': '{{resolve:secretsmanager:${A}x${B}x${C}:SecretString:pw}}',
    })!;
    expect(countWildcards(pattern)).toBe(3);
  });

  it('handles the 2-arg Fn::Sub [template, vars] form', () => {
    recordSecretExpression(EXPR_PLAIN);
    recordSecretExpression(EXPR_STAGED);

    const redacted = redactSecretsForState({ P: SHARED }, new Map([[SHARED, EXPR_STAGED]]), {
      P: {
        'Fn::Sub': [
          '{{resolve:secretsmanager:cdkd-test-dynref-secret-${Acct}:SecretString:password}}',
          { Acct: { Ref: 'AWS::AccountId' } },
        ],
      },
    }) as Record<string, string>;

    expect(redacted['P']).toBe(EXPR_PLAIN);
  });

  // Except for the unknown-intrinsic row, relaxing a row's guard must change the answer or throw;
  // do not move rows with their own shapes onto MATCHING_PARTS.
  const MATCHING_PARTS = [
    '{{resolve:secretsmanager:cdkd-test-dynref-secret-',
    { Ref: 'AWS::AccountId' },
    ':SecretString:password}}',
  ];

  it.each([
    ['a multi-key object is not an intrinsic', { 'Fn::Join': ['', MATCHING_PARTS], Extra: 1 }],
    ['an Fn::Join that is not a 2-element array', { 'Fn::Join': ['', MATCHING_PARTS, 'extra'] }],
    [
      'an Fn::Join with a non-string delimiter',
      {
        'Fn::Join': [
          { Ref: 'Sep' },
          ['{{resolve:secretsmanager:cdkd-test-dynref-secret-1', ':SecretString:password}}'],
        ],
      },
    ],
    // The parts string must be the recorded expression itself, or the row stays green without the
    // guard.
    ['an Fn::Join whose parts are not an array', { 'Fn::Join': ['', EXPR_PLAIN] }],
    ['an Fn::Sub whose template is not a string', { 'Fn::Sub': [{ Ref: 'T' }, {}] }],
    ['an unknown intrinsic key', { 'Fn::Select': [0, MATCHING_PARTS] }],
  ])('refuses %s', (_label, source) => {
    recordSecretExpression(EXPR_PLAIN);

    const redacted = redactSecretsForState({ P: SHARED }, new Map([[SHARED, EXPR_STAGED]]), {
      P: source,
    }) as Record<string, string>;

    expect(redacted['P']).toBe(EXPR_STAGED);
  });

  it('refuses an empty bag leaf even when the skeleton matches', () => {
    recordSecretExpression(EXPR_PLAIN);

    const redacted = redactSecretsForState({ P: '' }, new Map([['', EXPR_PLAIN]]), {
      P: SOURCE_PLAIN,
    }) as Record<string, string>;

    expect(redacted['P']).toBe('');
  });

  // The matched candidate must be absent from the map's values, or condition 3 refuses first and
  // condition 1 goes untested.
  it('refuses when the bag leaf is not the matched secret plaintext', () => {
    recordSecretExpression(EXPR_PLAIN);
    recordSecretExpression(EXPR_STAGED);

    const redacted = redactSecretsForState(
      { SECRET_PASSWORD: 'masked-by-aws' },
      new Map([[SHARED, EXPR_STAGED]]),
      { SECRET_PASSWORD: SOURCE_PLAIN },
      TEMPLATE_SOURCED_RULES
    ) as Record<string, string>;

    expect(redacted['SECRET_PASSWORD']).toBe('masked-by-aws');
  });

  it('leaves an EMBEDDED secret to the value scan rather than replacing the whole leaf', () => {
    recordSecretExpression(EXPR_PLAIN);

    const embedded = {
      'Fn::Join': [
        '',
        ['postgres://admin:', '{{resolve:secretsmanager:cdkd-test-dynref-secret-', { Ref: 'A' }, ':SecretString:password}}', '@db:5432'],
      ],
    };

    const redacted = redactSecretsForState(
      { Url: `postgres://admin:${SHARED}@db:5432` },
      new Map([[SHARED, EXPR_PLAIN]]),
      { Url: embedded }
    ) as Record<string, string>;

    expect(redacted['Url']).toBe(`postgres://admin:${EXPR_PLAIN}@db:5432`);
  });

  it('refuses a candidate the pass recorded against another plaintext', () => {
    const OTHER_VALUE = 'a-completely-different-secret';
    recordSecretExpression(EXPR_PLAIN);

    const redacted = redactSecretsForState(
      { P: SHARED },
      new Map([
        [OTHER_VALUE, EXPR_PLAIN],
        [SHARED, EXPR_STAGED],
      ]),
      { P: SOURCE_PLAIN }
    ) as Record<string, string>;

    expect(redacted['P']).toBe(EXPR_STAGED);
  });

  it('refuses a candidate the pass recorded against MORE THAN ONE plaintext', () => {
    recordSecretExpression(EXPR_PLAIN);
    recordSecretExpression(EXPR_STAGED);

    const ambiguous = {
      'Fn::Join': [
        '',
        [
          '{{resolve:secretsmanager:cdkd-test-dynref-secret-',
          { Ref: 'AWS::AccountId' },
          ':SecretString:password',
          { Ref: 'Stage' },
          '}}',
        ],
      ],
    };

    const redacted = redactSecretsForState(
      { P: SHARED },
      new Map([
        ['a-different-plaintext', EXPR_PLAIN],
        [SHARED, EXPR_PLAIN],
      ]),
      { P: ambiguous }
    ) as Record<string, string>;

    expect(redacted['P']).toBe(EXPR_STAGED);
  });

  it('refuses the pass outright when a recorded candidate is pathologically long', () => {
    recordSecretExpression(EXPR_PLAIN);
    recordSecretExpression(`{{resolve:secretsmanager:${'x'.repeat(600)}:SecretString:pw}}`);

    const redacted = redactSecretsForState({ P: SHARED }, new Map([[SHARED, EXPR_STAGED]]), {
      P: SOURCE_PLAIN,
    }) as Record<string, string>;

    expect(redacted['P']).toBe(EXPR_STAGED);
  });

  it('refuses rather than SKIPPING a long candidate that would have matched', () => {
    const LONG = `{{resolve:secretsmanager:${'y'.repeat(520)}:SecretString:password}}`;
    const SHORT = '{{resolve:secretsmanager:short-secret:SecretString:password}}';
    // SURVIVOR must not match the skeleton, so only the value scan can reach it.
    const SURVIVOR = '{{resolve:secretsmanager:unrelated:SecretString:other}}';
    recordSecretExpression(LONG);
    recordSecretExpression(SHORT);

    const redacted = redactSecretsForState({ P: SHARED }, new Map([[SHARED, SURVIVOR]]), {
      P: {
        'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: 'Name' }, ':SecretString:password}}']],
      },
    }) as Record<string, string>;

    expect(redacted['P']).toBe(SURVIVOR);
  });

  it('never persists a public ssm expression through the skeleton path', () => {
    const PUBLIC_HOST = 'db.example.com';
    recordSecretExpression(EXPR_PLAIN);

    const redacted = redactSecretsForState(
      { Host: PUBLIC_HOST },
      new Map([[SHARED, EXPR_PLAIN]]),
      { Host: { 'Fn::Join': ['', ['{{resolve:ssm:/app/', { Ref: 'Env' }, '/host}}']] } }
    ) as Record<string, string>;

    expect(redacted['Host']).toBe(PUBLIC_HOST);
  });

  it('positions an AWS readback against a TEMPLATE intrinsic source', () => {
    recordSecretExpression(EXPR_PLAIN);
    recordSecretExpression(EXPR_STAGED);

    const redacted = redactSecretsForState(
      { SECRET_PASSWORD: SHARED },
      new Map([[SHARED, EXPR_STAGED]]),
      { SECRET_PASSWORD: SOURCE_PLAIN },
      TEMPLATE_SOURCED_RULES
    ) as Record<string, string>;

    expect(redacted['SECRET_PASSWORD']).toBe(EXPR_PLAIN);
  });

  it('ignores an object source that is not a single-key Fn::Join / Fn::Sub', () => {
    recordSecretExpression(EXPR_PLAIN);

    const redacted = redactSecretsForState(
      { P: SHARED },
      new Map([[SHARED, EXPR_STAGED]]),
      { P: { Nested: EXPR_PLAIN } }
    ) as Record<string, string>;

    expect(redacted['P']).toBe(EXPR_STAGED);
  });
});

describe('IntrinsicFunctionResolver - records every secret expression (issue #1916)', () => {
  let resolver: IntrinsicFunctionResolver;

  const template: CloudFormationTemplate = { Resources: {} };

  beforeEach(() => {
    resolver = new IntrinsicFunctionResolver();
    resetAccountInfoCache();
    clearRecordedSecretExpressions();
    mockSecretsManagerSend.mockReset();
    mockSSMSend.mockReset();
  });

  afterEach(() => {
    resetAccountInfoCache();
    clearRecordedSecretExpressions();
  });

  it('lets a collapsed secretsmanager pair behind an Fn::Join be separated again', async () => {
    mockSecretsManagerSend.mockResolvedValue({
      SecretString: JSON.stringify({ password: SHARED }),
    });

    const recordedSecretValues: RecordedSecretValues = new Map();
    const context: ResolverContext = { template, resources: {}, recordedSecretValues };

    const source = {
      Variables: { SECRET_PASSWORD: SOURCE_PLAIN, SECRET_PASSWORD_STAGED: SOURCE_STAGED },
    };
    const resolved = (await resolver.resolve(source, context)) as {
      Variables: Record<string, string>;
    };

    expect(resolved.Variables['SECRET_PASSWORD']).toBe(SHARED);
    expect(resolved.Variables['SECRET_PASSWORD_STAGED']).toBe(SHARED);
    expect(recordedSecretValues.size).toBe(1);

    const redacted = redactSecretsForState(resolved, recordedSecretValues, source) as {
      Variables: Record<string, string>;
    };

    expect(redacted.Variables['SECRET_PASSWORD']).toBe(EXPR_PLAIN);
    expect(redacted.Variables['SECRET_PASSWORD_STAGED']).toBe(EXPR_STAGED);
    expect(JSON.stringify(redacted)).not.toContain(SHARED);
  });

  it('does NOT pin an ssm reference whose Type came back unclassifiable', async () => {
    mockSSMSend.mockResolvedValue({ Parameter: { Value: SHARED, Type: undefined } });

    const recordedSecretValues: RecordedSecretValues = new Map();
    const expression = '{{resolve:ssm:/app/unknown-type}}';
    await resolveDynamicReferences(resolver, expression, {
      template,
      resources: {},
      recordedSecretValues,
    });

    expect(recordedSecretValues.get(SHARED)).toBe(expression);
    const redacted = redactSecretsForState({ P: 'plain-config' }, new Map(), {
      P: expression,
    }) as Record<string, string>;
    expect(redacted['P']).toBe('plain-config');
  });

  // Both orders are needed: they send the whole-value leaf through different arms.
  for (const [label, order] of [
    ['the whole-value sibling resolved LAST (holds the slot)', ['DSN', 'PW']],
    ['the whole-value sibling resolved FIRST (lost the slot)', ['PW', 'DSN']],
  ] as const) {
    it(`positions a literal leaf embedding an unclassifiable-Type ssm reference by its own span when ${label}`, async () => {
      mockSSMSend.mockResolvedValue({ Parameter: { Value: SHARED, Type: undefined } });

      const recordedSecretValues: RecordedSecretValues = new Map();
      const context: ResolverContext = { template, resources: {}, recordedSecretValues };
      const embedded = '{{resolve:ssm:/app/unknown-type/embedded}}';
      const whole = '{{resolve:ssm:/app/unknown-type/whole}}';
      const dsnSource = `postgres://app-svc:${embedded}@db.internal:5432/app`;
      const leaves = { DSN: dsnSource, PW: whole };
      const source = { Variables: Object.fromEntries(order.map((k) => [k, leaves[k]])) };

      const resolved = (await resolver.resolve(source, context)) as {
        Variables: Record<string, string>;
      };
      expect(resolved.Variables['DSN']).toBe(`postgres://app-svc:${SHARED}@db.internal:5432/app`);
      expect(resolved.Variables['PW']).toBe(SHARED);
      expect(recordedSecretValues.size).toBe(1);
      expect(recordedSecretValues.get(SHARED)).toBe(order[1] === 'PW' ? whole : embedded);

      const redacted = redactSecretsForState(resolved, recordedSecretValues, source) as {
        Variables: Record<string, string>;
      };

      expect(redacted.Variables['DSN']).toBe(dsnSource);
      expect(redacted.Variables['PW']).toBe(whole);
      expect(JSON.stringify(redacted)).not.toContain(SHARED);
      expect(redactSecretsForState({ P: 'plain-config' }, new Map(), { P: whole })).toEqual({
        P: 'plain-config',
      });
    });
  }
});
