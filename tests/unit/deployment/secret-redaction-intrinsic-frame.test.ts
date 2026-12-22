import { describe, expect, it, beforeEach, afterEach } from 'vite-plus/test';
import {
  clearRecordedSecretExpressions,
  recordResolvedPair,
  recordSecretExpression,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import { TEMPLATE_DERIVED_RULES } from '../../../src/deployment/secret-redaction/rules.js';

const ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:prod/db-AbCdEf';
const TOKEN_L2 = `{{resolve:secretsmanager:${ARN}:SecretString:pin::}}`;
const TOKEN_NAME = '{{resolve:secretsmanager:prod/db:SecretString:pin}}';
const TOKEN_STAGED = '{{resolve:secretsmanager:prod/db:SecretString:pin:AWSCURRENT}}';
const PIN = 'q7';

const L2_JOIN = {
  'Fn::Join': ['', ['port:{{resolve:secretsmanager:', { Ref: 'Secret' }, ':SecretString:pin::}}']],
};
const LITERAL_JOIN = { 'Fn::Join': ['', ['port:', TOKEN_NAME]] };
const SUB = { 'Fn::Sub': `port:${TOKEN_NAME}` };
const SUB_2ARG = {
  'Fn::Sub': ['port:{{resolve:secretsmanager:${Arn}:SecretString:pin::}}', { Arn: { Ref: 'Secret' } }],
};
const REGION_BEFORE = {
  'Fn::Join': [
    '',
    [
      { Ref: 'AWS::Region' },
      ':port:{{resolve:secretsmanager:',
      { Ref: 'Secret' },
      ':SecretString:pin::}}',
    ],
  ],
};
const REGION_OUTSIDE = {
  'Fn::Join': [
    '',
    [
      'port:{{resolve:secretsmanager:',
      { Ref: 'Secret' },
      ':SecretString:pin::}}@',
      { Ref: 'AWS::Region' },
    ],
  ],
};

const SHAPES = [
  ['the L2 Fn::Join (prefix fused into the opening part, ARN Ref inside the token)', L2_JOIN, TOKEN_L2],
  ['a hand-written Fn::Join of two literal parts', LITERAL_JOIN, TOKEN_NAME],
  ['a placeholder-free Fn::Sub', SUB, TOKEN_NAME],
  ['a 2-arg Fn::Sub with the ARN variable inside the token', SUB_2ARG, TOKEN_L2],
] as const;

function resolvedAlone(token: string, plaintext: string): RecordedSecretValues {
  const secrets: RecordedSecretValues = new Map([[plaintext, token]]);
  recordResolvedPair(secrets, token, plaintext);
  return secrets;
}

describe('an Fn::Join / Fn::Sub leaf embedding one token is positioned by its literal frame (issue #2745)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  describe('writes a 1-3 character middle as its token on a bag claimed same-generation', () => {
    for (const [label, source, token] of SHAPES) {
      it(`through ${label}`, () => {
        const secrets = resolvedAlone(token, PIN);
        const leaf = `port:${PIN}`;
        expect(redactSecretsForState(leaf, secrets)).toBe(leaf);

        const bag = { Dsn: leaf };

        expect(redactSecretsForState(bag, secrets, { Dsn: source }, TEMPLATE_DERIVED_RULES, true)).toEqual({
          Dsn: `port:${token}`,
        });
      });
    }

    // Keep `abc`: only a 3-character middle catches a needle floor lowered to 3.
    for (const middle of ['a', 'q7', 'abc'] as const) {
      it(`for a ${middle.length}-character middle: scan silent, unclaimed kept, claimed written`, () => {
        const secrets = resolvedAlone(TOKEN_L2, middle);
        const leaf = `port:${middle}`;
        expect(redactSecretsForState(leaf, secrets)).toBe(leaf);
        expect(redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: L2_JOIN })).toEqual({ Dsn: leaf });

        const bag = { Dsn: leaf };

        expect(redactSecretsForState(bag, secrets, { Dsn: L2_JOIN }, TEMPLATE_DERIVED_RULES, true)).toEqual({
          Dsn: `port:${TOKEN_L2}`,
        });
      });
    }

    it('through a token carrying exactly the cap of unknowable parts (three), which pins that only the token\'s OWN parts are counted', () => {
      // Exactly three `${}` inside the token, the wildcard cap, so a wrongly added leading
      // wildcard would refuse.
      const source = {
        'Fn::Sub': [
          'port:{{resolve:secretsmanager:arn:aws:secretsmanager:${Region}:${Account}:secret:${Name}:SecretString:pin::}}',
          { Region: { Ref: 'AWS::Region' }, Account: { Ref: 'AWS::AccountId' }, Name: { Ref: 'Secret' } },
        ],
      };
      const bag = { Dsn: `port:${PIN}` };

      expect(redactSecretsForState(bag, resolvedAlone(TOKEN_L2, PIN), { Dsn: source }, TEMPLATE_DERIVED_RULES, true)).toEqual({
        Dsn: `port:${TOKEN_L2}`,
      });
    });

    it('past a matching candidate this pass recorded under a DIFFERENT plaintext, which is skipped rather than counted', () => {
      const other = `{{resolve:secretsmanager:${ARN.replace('AbCdEf', 'GhIjKl')}:SecretString:pin::}}`;
      const secrets: RecordedSecretValues = new Map([
        [PIN, TOKEN_L2],
        ['zz', other],
      ]);
      recordResolvedPair(secrets, TOKEN_L2, PIN);
      recordResolvedPair(secrets, other, 'zz');
      const bag = { Dsn: `port:${PIN}` };

      expect(redactSecretsForState(bag, secrets, { Dsn: SUB_2ARG }, TEMPLATE_DERIVED_RULES, true)).toEqual({
        Dsn: `port:${TOKEN_L2}`,
      });
    });

    it('beside a whole-value sibling sharing the plaintext, from its OWN token rather than the survivor', () => {
      // The staged sibling is recorded last on purpose, so it, not the leaf's own token, holds the
      // map slot.
      const secrets: RecordedSecretValues = new Map([[PIN, TOKEN_STAGED]]);
      recordResolvedPair(secrets, TOKEN_L2, PIN);
      recordResolvedPair(secrets, TOKEN_STAGED, PIN);
      const bag = { Dsn: `port:${PIN}`, Whole: PIN };

      expect(redactSecretsForState(bag, secrets, { Dsn: L2_JOIN, Whole: TOKEN_STAGED }, TEMPLATE_DERIVED_RULES, true)).toEqual({
        Dsn: `port:${TOKEN_L2}`,
        Whole: TOKEN_STAGED,
      });
    });

    it('is read for the object handed in and threaded down the walk — a sub-bag walked on its own is not claimed', () => {
      const secrets = resolvedAlone(TOKEN_L2, PIN);
      const source = { Environment: { Variables: { Dsn: L2_JOIN } } };
      const bag = { Environment: { Variables: { Dsn: `port:${PIN}` } } };

      expect(redactSecretsForState(bag, secrets, source, TEMPLATE_DERIVED_RULES, true)).toEqual({
        Environment: { Variables: { Dsn: `port:${TOKEN_L2}` } },
      });
      expect(
        redactSecretsForState(bag.Environment, secrets, source.Environment)
      ).toEqual({ Variables: { Dsn: `port:${PIN}` } });
    });

    it('for an ssm token this pass resolved but never PINNED, which also lost the map slot', () => {
      const SSM = '{{resolve:ssm:/prod/db/pin}}';
      const secrets: RecordedSecretValues = new Map([[PIN, TOKEN_STAGED]]);
      recordResolvedPair(secrets, SSM, PIN);
      recordResolvedPair(secrets, TOKEN_STAGED, PIN);
      const bag = { Dsn: `port:${PIN}`, Whole: PIN };

      expect(
        redactSecretsForState(bag, secrets, { Dsn: { 'Fn::Sub': `port:${SSM}` }, Whole: TOKEN_STAGED }, TEMPLATE_DERIVED_RULES, true)
      ).toEqual({ Dsn: `port:${SSM}`, Whole: TOKEN_STAGED });
    });
  });

  describe('leaves a 1-3 character middle to the value scan on a bag NOBODY claimed', () => {
    for (const [label, source, token] of SHAPES) {
      it(`through ${label}`, () => {
        const secrets = resolvedAlone(token, PIN);
        const leaf = `port:${PIN}`;

        const persisted = redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: source });

        // A source of only template text and whole tokens is persisted as spelled, claim or not;
        // value-bearing parts need the claim.
        if (source === LITERAL_JOIN || source === SUB) {
          expect(persisted).toEqual({ Dsn: `port:${token}` });
          return;
        }
        expect(persisted).toEqual({ Dsn: redactSecretsForState(leaf, secrets) });
        expect(persisted).toEqual({ Dsn: leaf });
      });
    }
  });

  describe('above the needle floor, positions the leaf with or without the claim', () => {
    const LONG = 'q7-long-enough-pin';

    it('writes the join leaf its OWN token where the scan wrote the survivor', () => {
      const secrets: RecordedSecretValues = new Map([[LONG, TOKEN_STAGED]]);
      recordResolvedPair(secrets, TOKEN_L2, LONG);
      recordResolvedPair(secrets, TOKEN_STAGED, LONG);
      const leaf = `port:${LONG}`;
      expect(redactSecretsForState(leaf, secrets)).toBe(`port:${TOKEN_STAGED}`);

      const persisted = redactSecretsForState(
        { Dsn: leaf, Whole: LONG },
        secrets,
        { Dsn: L2_JOIN, Whole: TOKEN_STAGED }
      );

      expect(persisted).toEqual({ Dsn: `port:${TOKEN_L2}`, Whole: TOKEN_STAGED });
    });

    it('keeps the scan answer where another 4+ character needle interferes with the frame', () => {
      const secrets: RecordedSecretValues = new Map([
        [LONG, TOKEN_L2],
        ['port', '{{resolve:secretsmanager:other:SecretString:word}}'],
      ]);
      recordResolvedPair(secrets, TOKEN_L2, LONG);
      const leaf = `port:${LONG}`;
      const bag = { Dsn: leaf };

      const persisted = redactSecretsForState(bag, secrets, { Dsn: L2_JOIN }, TEMPLATE_DERIVED_RULES, true);

      expect(persisted).toEqual({ Dsn: redactSecretsForState(leaf, secrets) });
      expect(persisted).not.toEqual({ Dsn: `port:${TOKEN_L2}` });
    });
  });

  it('a source spelling two tokens and text only is persisted as spelled (#7037)', () => {
    const persisted = redactSecretsForState(
      { Dsn: `port:${PIN}:${PIN}` },
      resolvedAlone(TOKEN_NAME, PIN),
      { Dsn: { 'Fn::Sub': `port:${TOKEN_NAME}:${TOKEN_NAME}` } },
      TEMPLATE_DERIVED_RULES,
      true
    );
    expect(persisted).toEqual({ Dsn: `port:${TOKEN_NAME}:${TOKEN_NAME}` });
  });

  describe('refuses, and the leaf keeps the value scan answer', () => {
    const refusals: Array<[string, () => { bag: Record<string, string>; source: Record<string, unknown>; secrets: RecordedSecretValues }]> = [
      [
        'two candidate expressions match the token pattern',
        () => {
          const other = `{{resolve:secretsmanager:${ARN.replace('AbCdEf', 'GhIjKl')}:SecretString:pin::}}`;
          const secrets: RecordedSecretValues = new Map([[PIN, other]]);
          recordResolvedPair(secrets, TOKEN_L2, PIN);
          recordResolvedPair(secrets, other, PIN);
          return { bag: { Dsn: `port:${PIN}` }, source: { Dsn: SUB_2ARG }, secrets };
        },
      ],
      [
        'the bag does not carry the frame the source states',
        () => ({
          bag: { Dsn: `host:${PIN}` },
          source: { Dsn: SUB },
          secrets: resolvedAlone(TOKEN_NAME, PIN),
        }),
      ],
      [
        'a non-literal part sits OUTSIDE the token (a region Ref after it) — the deferred nonliteral-frame shape, refused by the frame check since no bag character equals the rendered placeholder',
        () => ({
          bag: { Dsn: `port:${PIN}@us-east-1` },
          source: { Dsn: REGION_OUTSIDE },
          secrets: resolvedAlone(TOKEN_L2, PIN),
        }),
      ],
      [
        'a non-literal part sits OUTSIDE the token and the bag happens to carry the placeholder character there — the explicit frame refusal, where the frame check alone would accept',
        () => ({
          bag: { Dsn: `port:${PIN}@\u0000` },
          source: { Dsn: REGION_OUTSIDE },
          secrets: resolvedAlone(TOKEN_L2, PIN),
        }),
      ],
      [
        'a non-literal part sits BEFORE the token and the bag happens to carry the placeholder character there — the prefix arm of the same refusal',
        () => ({
          bag: { Dsn: `\u0000:port:${PIN}` },
          source: { Dsn: REGION_BEFORE },
          secrets: resolvedAlone(TOKEN_L2, PIN),
        }),
      ],
      [
        'a matching candidate this pass recorded against two plaintexts is named by the pair table alone, beside a valid one — counted, so the match is not unique',
        () => {
          const other = `{{resolve:secretsmanager:${ARN.replace('AbCdEf', 'GhIjKl')}:SecretString:pin::}}`;
          const secrets = resolvedAlone(TOKEN_L2, PIN);
          recordResolvedPair(secrets, other, 'aa');
          recordResolvedPair(secrets, other, 'bb');
          return { bag: { Dsn: `port:${PIN}` }, source: { Dsn: SUB_2ARG }, secrets };
        },
      ],
      [
        'a matching competitor is known only to the process-wide expression set, beside a valid pass-local candidate — counted, so the match is not unique',
        () => {
          const other = `{{resolve:secretsmanager:${ARN.replace('AbCdEf', 'GhIjKl')}:SecretString:pin::}}`;
          recordSecretExpression(other);
          return { bag: { Dsn: `port:${PIN}` }, source: { Dsn: SUB_2ARG }, secrets: resolvedAlone(TOKEN_L2, PIN) };
        },
      ],
      [
        'a matching competitor is known only through the map\'s survivor slot (no pair, not pinned), beside a valid pass-local candidate — counted, so the match is not unique',
        () => {
          const other = `{{resolve:secretsmanager:${ARN.replace('AbCdEf', 'GhIjKl')}:SecretString:pin::}}`;
          const secrets: RecordedSecretValues = new Map([[PIN, other]]);
          recordResolvedPair(secrets, TOKEN_L2, PIN);
          return { bag: { Dsn: `port:${PIN}` }, source: { Dsn: SUB_2ARG }, secrets };
        },
      ],
      [
        'the matched candidate has a valid pair for a DIFFERENT middle (a collapsed loser of another value) while the map holds a survivor for this one',
        () => {
          const survivorOfZz = `{{resolve:secretsmanager:${ARN.replace('AbCdEf', 'GhIjKl')}:SecretString:pw::}}`;
          const secrets: RecordedSecretValues = new Map([
            [PIN, TOKEN_STAGED],
            ['zz', survivorOfZz],
          ]);
          recordResolvedPair(secrets, TOKEN_STAGED, PIN);
          recordResolvedPair(secrets, survivorOfZz, 'zz');
          recordResolvedPair(secrets, TOKEN_L2, 'zz');
          return { bag: { Dsn: `port:${PIN}` }, source: { Dsn: L2_JOIN }, secrets };
        },
      ],
      [
        'a literal part carries a regex metacharacter that a candidate differs at (the literal is matched verbatim, not as a pattern)',
        () => {
          const spelled = '{{resolve:secretsmanager:prod.db:SecretString:pin}}';
          const candidate = '{{resolve:secretsmanager:prodXdb:SecretString:pin}}';
          return {
            bag: { Dsn: `port:${PIN}` },
            source: { Dsn: { 'Fn::Sub': `port:${spelled}` } },
            secrets: resolvedAlone(candidate, PIN),
          };
        },
      ],
      [
        'this pass recorded no pair for the matched candidate (a map copied without its evidence)',
        () => ({
          bag: { Dsn: `port:${PIN}` },
          source: { Dsn: L2_JOIN },
          secrets: new Map(resolvedAlone(TOKEN_L2, PIN)),
        }),
      ],
      [
        'this pass recorded the matched candidate against TWO plaintexts (a conflicting pair)',
        () => {
          const secrets: RecordedSecretValues = new Map([[PIN, TOKEN_L2]]);
          recordResolvedPair(secrets, TOKEN_L2, PIN);
          recordResolvedPair(secrets, TOKEN_L2, 'zz');
          return { bag: { Dsn: `port:${PIN}` }, source: { Dsn: L2_JOIN }, secrets };
        },
      ],
      [
        'the token carries more unknowable parts than the skeleton cap allows',
        () => ({
          bag: { Dsn: `port:${PIN}` },
          source: {
            Dsn: {
              'Fn::Sub':
                'port:{{resolve:secretsmanager:${A}-${B}-${C}-${D}:SecretString:pin::}}',
            },
          },
          secrets: resolvedAlone(TOKEN_L2, PIN),
        }),
      ],
      [
        'a candidate exceeds the skeleton length bound (the whole pass is refused, not the candidate skipped)',
        () => {
          const secrets = resolvedAlone(TOKEN_L2, PIN);
          secrets.set('other-plaintext', `{{resolve:secretsmanager:${'x'.repeat(600)}:SecretString:pw}}`);
          return { bag: { Dsn: `port:${PIN}` }, source: { Dsn: L2_JOIN }, secrets };
        },
      ],
      [
        'a literal part carries the rendering placeholder itself, which would otherwise widen the token pattern',
        () => {
          const spelled = '{{resolve:secretsmanager:prod\u0000db:SecretString:pin}}';
          const candidate = '{{resolve:secretsmanager:prod-db:SecretString:pin}}';
          return {
            bag: { Dsn: `port:${PIN}` },
            source: { Dsn: { 'Fn::Sub': `port:${spelled}` } },
            secrets: resolvedAlone(candidate, PIN),
          };
        },
      ],
      [
        'the source cannot be parsed into segments (an Fn::Join whose delimiter is itself an intrinsic), so the marked bag keeps the scan answer rather than throwing',
        () => ({
          bag: { Dsn: `port:${PIN}` },
          source: { Dsn: { 'Fn::Join': [{ Ref: 'Delimiter' }, ['port:', TOKEN_NAME]] } },
          secrets: resolvedAlone(TOKEN_NAME, PIN),
        }),
      ],
    ];

    for (const [label, build] of refusals) {
      it(`when ${label}`, () => {
        const { bag, source, secrets } = build();
        const leaf = bag['Dsn']!;

        const persisted = redactSecretsForState(bag, secrets, source, TEMPLATE_DERIVED_RULES, true);

        expect(persisted).toEqual({ Dsn: redactSecretsForState(leaf, secrets) });
        expect(persisted).toEqual({ Dsn: leaf });
      });
    }
  });

  describe('a WHOLE-token intrinsic leaf (an empty frame)', () => {
    it('keeps the skeleton arm answer where that arm answered, on evidence the frame arm lacks', () => {
      recordSecretExpression(TOKEN_L2);
      const secrets: RecordedSecretValues = new Map([[PIN, TOKEN_STAGED]]);
      const source = { 'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: 'Secret' }, ':SecretString:pin::}}']] };

      expect(redactSecretsForState({ Whole: PIN }, secrets, { Whole: source })).toEqual({
        Whole: TOKEN_L2,
      });
    });

    it('is written back as ITSELF where the skeleton arm refused it: an unpinned ssm token that lost the map slot', () => {
      const SSM = '{{resolve:ssm:/prod/db/pin}}';
      const secrets: RecordedSecretValues = new Map([[PIN, TOKEN_STAGED]]);
      recordResolvedPair(secrets, SSM, PIN);
      recordResolvedPair(secrets, TOKEN_STAGED, PIN);
      const source = { 'Fn::Join': ['', ['{{resolve:ssm:', '/prod/db/pin}}']] };
      expect(redactSecretsForState(PIN, secrets)).toBe(TOKEN_STAGED);

      expect(
        redactSecretsForState({ Whole: PIN, Staged: PIN }, secrets, { Whole: source, Staged: TOKEN_STAGED })
      ).toEqual({ Whole: SSM, Staged: TOKEN_STAGED });
    });
  });

  describe('beside a FRAMED whole-value entry, the nested-stack carry\'s (issue #2745)', () => {
    it('still writes the leaf its own token, and an unrelated frame beside it its own', () => {
      const secrets = resolvedAlone(TOKEN_L2, PIN);
      secrets.set(`port:${PIN}`, `port:${TOKEN_L2}`);
      const bag = { Dsn: `port:${PIN}`, Url: `url:${PIN}` };
      const URL_JOIN = {
        'Fn::Join': ['', ['url:{{resolve:secretsmanager:', { Ref: 'Secret' }, ':SecretString:pin::}}']],
      };

      expect(redactSecretsForState(bag, secrets, { Dsn: L2_JOIN, Url: URL_JOIN }, TEMPLATE_DERIVED_RULES, true)).toEqual({
        Dsn: `port:${TOKEN_L2}`,
        Url: `url:${TOKEN_L2}`,
      });
    });

    it('makes this arm refuse an intrinsic-sourced leaf once the framed entry exceeds the candidate length cap, so it falls to the value scan (residual (c))', () => {
      // 600 exceeds the unexported MAX_SKELETON_CANDIDATE_LENGTH (512).
      const secrets = resolvedAlone(TOKEN_L2, PIN);
      const longPrefix = 'p'.repeat(600);
      secrets.set(`${longPrefix}:${PIN}`, `${longPrefix}:${TOKEN_L2}`);
      const leaf = `port:${PIN}`;
      const bag = { Dsn: leaf };

      expect(redactSecretsForState(bag, secrets, { Dsn: L2_JOIN }, TEMPLATE_DERIVED_RULES, true)).toEqual({ Dsn: leaf });
    });
  });

  describe('residual, stated on the docstring rather than closed', () => {
    it('takes a same-service SECRET sibling\'s expression for a leaf whose own reference resolved PUBLIC and whose value coincides with the middle', () => {
      const SECURE = '{{resolve:ssm:/secure/x}}';
      const secrets = resolvedAlone(SECURE, PIN);
      const source = { 'Fn::Join': ['', ['port:{{resolve:ssm:', { Ref: 'PublicParam' }, '}}']] };
      expect(redactSecretsForState(`port:${PIN}`, secrets)).toBe(`port:${PIN}`);

      const persisted = redactSecretsForState({ Dsn: `port:${PIN}` }, secrets, {
        Dsn: source,
      }, TEMPLATE_DERIVED_RULES, true);

      expect(persisted).toEqual({ Dsn: `port:${SECURE}` });
    });
  });
});
