import { describe, expect, it, beforeEach, afterEach } from 'vite-plus/test';
import {
  clearRecordedSecretExpressions,
  markSameGenerationBag,
  mergeResolvedPairs,
  recordResolvedPair,
  SECRET_MASK,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  TEMPLATE_DERIVED_RULES,
  TEMPLATE_SOURCED_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

// `secretsmanager` on purpose: the whole-value sibling is positioned by spelling, so only the
// embedded leaf exercises the span arm.
const NAME = '{{resolve:secretsmanager:prod/db:SecretString:pw}}';
const NAME_V1 = '{{resolve:secretsmanager:prod/db:SecretString:pw:AWSCURRENT}}';
const PW = 'cdkd-2485-shared-plaintext';
const PREFIX = 'postgres://app-svc:';
const SUFFIX = '@db.internal:5432/app';
const EMBEDDED_SOURCE = `${PREFIX}${NAME}${SUFFIX}`;

function collapsedOnto(winner: string): RecordedSecretValues {
  return new Map([[PW, winner]]);
}

// One resource on purpose: secrets maps are per logical id, so two resources would pass with or
// without the arm.
describe('a literal leaf embedding one token is positioned by its own span (issue #2485)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  for (const [label, winner] of [
    ['the versioned sibling won the map slot', NAME_V1],
    ['the embedded token itself won the map slot', NAME],
  ] as const) {
    it(`persists each leaf's OWN expression when ${label}`, () => {
      const secrets = collapsedOnto(winner);
      recordResolvedPair(secrets, NAME, PW);
      recordResolvedPair(secrets, NAME_V1, PW);
      const source = { Whole: NAME_V1, Dsn: EMBEDDED_SOURCE };
      const bag = { Whole: PW, Dsn: `${PREFIX}${PW}${SUFFIX}` };

      const persisted = redactSecretsForState(bag, secrets, source);

      expect(persisted).toEqual({ Whole: NAME_V1, Dsn: EMBEDDED_SOURCE });
    });
  }

  for (const [label, rules] of [
    ['the template-DERIVED rules (the deploy persist walk)', TEMPLATE_DERIVED_RULES],
    ['the template-SOURCED rules (a scrub / observed walk)', TEMPLATE_SOURCED_RULES],
  ] as const) {
    it(`leaves an embedded 1-3 character secret to the value scan on a bag NOBODY claimed, under ${label}`, () => {
      const secrets: RecordedSecretValues = new Map([['ab', NAME_V1]]);
      recordResolvedPair(secrets, NAME, 'ab');
      recordResolvedPair(secrets, NAME_V1, 'ab');
      const leaf = `${PREFIX}ab${SUFFIX}`;

      const persisted = redactSecretsForState(
        { Dsn: leaf },
        secrets,
        { Dsn: EMBEDDED_SOURCE },
        rules
      );

      expect(persisted).toEqual({ Dsn: redactSecretsForState(leaf, secrets) });
      expect(persisted).toEqual({ Dsn: leaf });
    });
  }

  describe('writes an embedded 1-3 character secret as its token on a bag claimed same-generation (issue #2516)', () => {
    for (const middle of ['a', 'ab', 'abc'] as const) {
      it(`for a ${middle.length}-character middle, alone`, () => {
        const secrets: RecordedSecretValues = new Map([[middle, NAME]]);
        recordResolvedPair(secrets, NAME, middle);
        const leaf = `${PREFIX}${middle}${SUFFIX}`;
        const bag = { Dsn: leaf };

        expect(redactSecretsForState(leaf, secrets)).toBe(leaf);
        expect(redactSecretsForState(bag, secrets, { Dsn: EMBEDDED_SOURCE }, TEMPLATE_DERIVED_RULES, true)).toEqual({
          Dsn: EMBEDDED_SOURCE,
        });
      });

      for (const [label, winner] of [
        ['the versioned sibling won the map slot', NAME_V1],
        ['the embedded token itself won the map slot', NAME],
      ] as const) {
        it(`for a ${middle.length}-character middle beside a whole-value sibling sharing the plaintext, when ${label}`, () => {
          const secrets: RecordedSecretValues = new Map([[middle, winner]]);
          recordResolvedPair(secrets, NAME, middle);
          recordResolvedPair(secrets, NAME_V1, middle);
          const source = { Whole: NAME_V1, Dsn: EMBEDDED_SOURCE };
          const bag = { Whole: middle, Dsn: `${PREFIX}${middle}${SUFFIX}` };

          expect(redactSecretsForState(bag, secrets, source, TEMPLATE_DERIVED_RULES, true)).toEqual({
            Whole: NAME_V1,
            Dsn: EMBEDDED_SOURCE,
          });
        });
      }
    }

    it('is read for the object handed in and threaded down the walk — a sub-bag walked on its own is not claimed', () => {
      const secrets: RecordedSecretValues = new Map([['ab', NAME]]);
      recordResolvedPair(secrets, NAME, 'ab');
      const leaf = `${PREFIX}ab${SUFFIX}`;
      const bag = { Env: { Vars: { Dsn: leaf } } };
      const source = { Env: { Vars: { Dsn: EMBEDDED_SOURCE } } };

      expect(redactSecretsForState(bag, secrets, source, TEMPLATE_DERIVED_RULES, true)).toEqual({
        Env: { Vars: { Dsn: EMBEDDED_SOURCE } },
      });
      expect(redactSecretsForState(bag.Env, secrets, source.Env)).toEqual({
        Vars: { Dsn: leaf },
      });
    });

    it('is threaded through BOTH array descents — keyed by an identity field, and positional', () => {
      const secrets: RecordedSecretValues = new Map([['ab', NAME]]);
      recordResolvedPair(secrets, NAME, 'ab');
      const leaf = `${PREFIX}ab${SUFFIX}`;
      const keyed = { Env: [{ Name: 'DSN', Value: leaf }] };
      const positional = { List: [leaf] };

      expect(
        redactSecretsForState(keyed, secrets, { Env: [{ Name: 'DSN', Value: EMBEDDED_SOURCE }] }, TEMPLATE_DERIVED_RULES, true)
      ).toEqual({ Env: [{ Name: 'DSN', Value: EMBEDDED_SOURCE }] });
      expect(redactSecretsForState(positional, secrets, { List: [EMBEDDED_SOURCE] }, TEMPLATE_DERIVED_RULES, true)).toEqual({
        List: [EMBEDDED_SOURCE],
      });
      const fallback = {
        Env: [
          { Name: 'HOST', Value: 'db.internal' },
          { Name: 'RENAMED', Value: leaf },
        ],
      };
      expect(
        redactSecretsForState(fallback, secrets, {
          Env: [
            { Name: 'HOST', Value: 'db.internal' },
            { Name: 'DSN', Value: EMBEDDED_SOURCE },
          ],
        }, TEMPLATE_DERIVED_RULES, true)
      ).toEqual({
        Env: [
          { Name: 'HOST', Value: 'db.internal' },
          { Name: 'RENAMED', Value: EMBEDDED_SOURCE },
        ],
      });
    });

    it('reads the claim from its argument, never off the object: a MARKED bag walked unclaimed keeps the scan answer (go-to-k/cdkd#5047)', () => {
      const secrets: RecordedSecretValues = new Map([['ab', NAME]]);
      recordResolvedPair(secrets, NAME, 'ab');
      const leaf = `${PREFIX}ab${SUFFIX}`;
      const bag = { Dsn: leaf };
      const marked = markSameGenerationBag({ ...bag });

      expect(redactSecretsForState(marked, secrets, { Dsn: EMBEDDED_SOURCE })).toEqual({ Dsn: leaf });
      expect(redactSecretsForState(bag, new Map(secrets), { Dsn: EMBEDDED_SOURCE }, TEMPLATE_DERIVED_RULES, true)).toEqual({
        Dsn: leaf,
      });
    });

    it('still needs the pair: a marked bag whose source token this pass did not resolve keeps the scan\'s answer', () => {
      const secrets: RecordedSecretValues = new Map([['ab', NAME_V1]]);
      recordResolvedPair(secrets, NAME_V1, 'ab');
      const leaf = `${PREFIX}ab${SUFFIX}`;
      const bag = { Dsn: leaf };

      expect(redactSecretsForState(bag, secrets, { Dsn: EMBEDDED_SOURCE }, TEMPLATE_DERIVED_RULES, true)).toEqual({ Dsn: leaf });
    });

    for (const [label, first, second] of [
      ['the matching value was recorded FIRST', 'ab', 'xy'],
      ['the matching value was recorded LAST', 'xy', 'ab'],
    ] as const) {
      it(`for an expression this pass saw resolve to TWO values, even on a marked bag (${label})`, () => {
        const secrets: RecordedSecretValues = new Map([['ab', NAME]]);
        recordResolvedPair(secrets, NAME, first);
        recordResolvedPair(secrets, NAME, second);
        const leaf = `${PREFIX}ab${SUFFIX}`;
        const bag = { Dsn: leaf };

        expect(redactSecretsForState(bag, secrets, { Dsn: EMBEDDED_SOURCE }, TEMPLATE_DERIVED_RULES, true)).toEqual({
          Dsn: leaf,
        });
      });
    }

    it('for an EMPTY middle on a marked bag — the frame refusal is load-bearing here', () => {
      // The '' map entry is required: without it the `survivor` guard catches a `<` mutant and the
      // frame refusal goes untested.
      const secrets = collapsedOnto(NAME_V1);
      secrets.set('', NAME);
      recordResolvedPair(secrets, NAME, '');
      const leaf = `${PREFIX}${SUFFIX}`;
      const bag = { Dsn: leaf };

      expect(redactSecretsForState(bag, secrets, { Dsn: EMBEDDED_SOURCE }, TEMPLATE_DERIVED_RULES, true)).toEqual({ Dsn: leaf });
    });

    describe('keeps refusing the three interference cases under the claim', () => {
      function marked(leaf: string) {
        return { Dsn: leaf };
      }

      it('a WHOLE leaf that is itself another recorded plaintext', () => {
        const secrets: RecordedSecretValues = new Map([['ab', NAME]]);
        recordResolvedPair(secrets, NAME, 'ab');
        const leaf = `${PREFIX}ab${SUFFIX}`;
        const OTHER = '{{resolve:secretsmanager:whole/leaf:SecretString:dsn}}';
        secrets.set(leaf, OTHER);
        recordResolvedPair(secrets, OTHER, leaf);

        const persisted = redactSecretsForState(marked(leaf), secrets, { Dsn: EMBEDDED_SOURCE }, TEMPLATE_DERIVED_RULES, true);

        expect(persisted).toEqual({ Dsn: redactSecretsForState(leaf, secrets) });
        expect(persisted).toEqual({ Dsn: OTHER });
      });

      it('a literal frame that ITSELF equals a recorded plaintext', () => {
        const secrets: RecordedSecretValues = new Map([['ab', NAME]]);
        recordResolvedPair(secrets, NAME, 'ab');
        const OTHER = '{{resolve:secretsmanager:frame/leaf:SecretString:host}}';
        secrets.set(SUFFIX, OTHER);
        recordResolvedPair(secrets, OTHER, SUFFIX);
        const leaf = `${PREFIX}ab${SUFFIX}`;

        const persisted = redactSecretsForState(marked(leaf), secrets, { Dsn: EMBEDDED_SOURCE }, TEMPLATE_DERIVED_RULES, true);

        expect(persisted).toEqual({ Dsn: redactSecretsForState(leaf, secrets) });
        expect(persisted).toEqual({ Dsn: `${PREFIX}ab${OTHER}` });
      });

      it('a needle that starts in the prefix and overlaps the middle', () => {
        const secrets: RecordedSecretValues = new Map([['ab', NAME]]);
        recordResolvedPair(secrets, NAME, 'ab');
        const overlapping = 'app-svc:a';
        const OTHER = '{{resolve:secretsmanager:overlap/leaf:SecretString:v}}';
        secrets.set(overlapping, OTHER);
        recordResolvedPair(secrets, OTHER, overlapping);
        const leaf = `${PREFIX}ab${SUFFIX}`;

        const persisted = redactSecretsForState(marked(leaf), secrets, { Dsn: EMBEDDED_SOURCE }, TEMPLATE_DERIVED_RULES, true);

        expect(persisted).toEqual({ Dsn: redactSecretsForState(leaf, secrets) });
        expect(persisted).toEqual({ Dsn: `postgres://${OTHER}b${SUFFIX}` });
      });
    });
  });

  it('carries the evidence into the outputs bag through mergeResolvedPairs, and nowhere else', () => {
    const passMap = collapsedOnto(NAME_V1);
    recordResolvedPair(passMap, NAME, PW);
    recordResolvedPair(passMap, NAME_V1, PW);
    const outputsBag: RecordedSecretValues = new Map();
    for (const [value, expr] of passMap) outputsBag.set(value, expr);
    const leaf = `${PREFIX}${PW}${SUFFIX}`;

    expect(redactSecretsForState({ Dsn: leaf }, outputsBag, { Dsn: EMBEDDED_SOURCE })).toEqual({
      Dsn: `${PREFIX}${NAME_V1}${SUFFIX}`,
    });
    mergeResolvedPairs(passMap, outputsBag);
    expect(redactSecretsForState({ Dsn: leaf }, outputsBag, { Dsn: EMBEDDED_SOURCE })).toEqual({
      Dsn: EMBEDDED_SOURCE,
    });
    const other = collapsedOnto(NAME_V1);
    recordResolvedPair(other, NAME, 'a-different-region-value');
    mergeResolvedPairs(other, outputsBag);
    expect(redactSecretsForState({ Dsn: leaf }, outputsBag, { Dsn: EMBEDDED_SOURCE })).toEqual({
      Dsn: `${PREFIX}${NAME_V1}${SUFFIX}`,
    });
    const vouching = collapsedOnto(NAME_V1);
    recordResolvedPair(vouching, NAME, PW);
    expect(redactSecretsForState({ Dsn: leaf }, vouching, { Dsn: EMBEDDED_SOURCE })).toEqual({
      Dsn: EMBEDDED_SOURCE,
    });
    const conflicted = collapsedOnto(NAME_V1);
    recordResolvedPair(conflicted, NAME, PW);
    recordResolvedPair(conflicted, NAME, 'a-different-region-value');
    mergeResolvedPairs(conflicted, vouching);
    expect(redactSecretsForState({ Dsn: leaf }, vouching, { Dsn: EMBEDDED_SOURCE })).toEqual({
      Dsn: `${PREFIX}${NAME_V1}${SUFFIX}`,
    });
  });

  it('keeps a conflict merged into a map with NO pairs yet, so a later valid pair cannot restore vouching (issue #2546)', () => {
    // The target map must start with no pairs, to reach the branch that creates its pair table for
    // a conflict.
    const conflicted = collapsedOnto(NAME_V1);
    recordResolvedPair(conflicted, NAME, PW);
    recordResolvedPair(conflicted, NAME, 'a-different-region-value');
    const outputsBag: RecordedSecretValues = new Map();
    for (const [value, expr] of conflicted) outputsBag.set(value, expr);
    mergeResolvedPairs(conflicted, outputsBag);

    const laterStack = collapsedOnto(NAME_V1);
    recordResolvedPair(laterStack, NAME, PW);
    expect(
      redactSecretsForState({ Dsn: `${PREFIX}${PW}${SUFFIX}` }, laterStack, {
        Dsn: EMBEDDED_SOURCE,
      })
    ).toEqual({ Dsn: EMBEDDED_SOURCE });
    mergeResolvedPairs(laterStack, outputsBag);

    expect(
      redactSecretsForState({ Dsn: `${PREFIX}${PW}${SUFFIX}` }, outputsBag, {
        Dsn: EMBEDDED_SOURCE,
      })
    ).toEqual({ Dsn: `${PREFIX}${NAME_V1}${SUFFIX}` });
  });

  it('writes the source token over a previous-generation middle that EQUALS this pass\'s plaintext — the class of answer the value scan already gave', () => {
    const secrets = collapsedOnto(NAME_V1);
    recordResolvedPair(secrets, NAME, PW);
    recordResolvedPair(secrets, NAME_V1, PW);
    const leaf = `${PREFIX}${PW}${SUFFIX}`;

    expect(redactSecretsForState(leaf, secrets)).toBe(`${PREFIX}${NAME_V1}${SUFFIX}`);
    expect(redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: EMBEDDED_SOURCE })).toEqual({
      Dsn: EMBEDDED_SOURCE,
    });
  });

  describe('keeps the pre-#2485 fall-through', () => {
    function fallThrough(leaf: string, secrets: RecordedSecretValues): string {
      return redactSecretsForState(leaf, secrets);
    }

    it('for a source with TWO spans one of which this pass never paired', () => {
      const secrets = collapsedOnto(NAME_V1);
      recordResolvedPair(secrets, NAME_V1, PW);
      const source = `${PREFIX}${NAME}:${NAME_V1}${SUFFIX}`;
      const leaf = `${PREFIX}${PW}:${PW}${SUFFIX}`;

      expect(redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: source })).toEqual({
        Dsn: fallThrough(leaf, secrets),
      });
      expect(fallThrough(leaf, secrets)).toBe(`${PREFIX}${NAME_V1}:${NAME_V1}${SUFFIX}`);
    });

    it('NOT for a source with TWO spans both paired to the leaf: the source states each span (#4644)', () => {
      const secrets = collapsedOnto(NAME_V1);
      recordResolvedPair(secrets, NAME, PW);
      recordResolvedPair(secrets, NAME_V1, PW);
      const source = `${PREFIX}${NAME}:${NAME_V1}${SUFFIX}`;
      const leaf = `${PREFIX}${PW}:${PW}${SUFFIX}`;

      expect(redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: source })).toEqual({
        Dsn: source,
      });
    });

    it('for a frame mismatch (the bag does not have the source shape)', () => {
      const secrets = collapsedOnto(NAME_V1);
      recordResolvedPair(secrets, NAME, PW);
      const leaf = `mysql://app-svc:${PW}${SUFFIX}`;

      expect(redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: EMBEDDED_SOURCE })).toEqual({
        Dsn: fallThrough(leaf, secrets),
      });
      expect(fallThrough(leaf, secrets)).toBe(`mysql://app-svc:${NAME_V1}${SUFFIX}`);
    });

    it('for a cross-generation bag whose framed middle no pass-local entry vouches for', () => {
      const secrets = collapsedOnto(NAME_V1);
      recordResolvedPair(secrets, NAME, PW);
      const leaf = `${PREFIX}an-earlier-generations-value${SUFFIX}`;

      const persisted = redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: EMBEDDED_SOURCE });

      expect(persisted).toEqual({ Dsn: fallThrough(leaf, secrets) });
      expect(persisted).toEqual({ Dsn: leaf });
    });

    it('for a previous-generation middle that EQUALS a sibling secret while the source token resolved to another value', () => {
      const secrets: RecordedSecretValues = new Map([['old-shared-pw', NAME_V1]]);
      recordResolvedPair(secrets, NAME_V1, 'old-shared-pw');
      recordResolvedPair(secrets, NAME, 'new-value-for-the-source');
      const leaf = `${PREFIX}old-shared-pw${SUFFIX}`;

      const persisted = redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: EMBEDDED_SOURCE });

      expect(persisted).toEqual({ Dsn: fallThrough(leaf, secrets) });
      expect(persisted).toEqual({ Dsn: `${PREFIX}${NAME_V1}${SUFFIX}` });
    });

    it('for a middle that is a mask-only NoEcho value (never recorded as a resolved pair)', () => {
      const secrets: RecordedSecretValues = new Map([['noecho-handler-output', SECRET_MASK]]);
      const leaf = `${PREFIX}noecho-handler-output${SUFFIX}`;

      const persisted = redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: EMBEDDED_SOURCE });

      expect(persisted).toEqual({ Dsn: fallThrough(leaf, secrets) });
      expect(persisted).toEqual({ Dsn: leaf });
    });

    it('for a WHOLE leaf that is itself another recorded plaintext (the scan\'s whole-value precedence)', () => {
      const secrets = collapsedOnto(NAME_V1);
      recordResolvedPair(secrets, NAME, PW);
      const leaf = `${PREFIX}${PW}${SUFFIX}`;
      const OTHER = '{{resolve:secretsmanager:whole/leaf:SecretString:dsn}}';
      secrets.set(leaf, OTHER);
      recordResolvedPair(secrets, OTHER, leaf);

      const persisted = redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: EMBEDDED_SOURCE });

      expect(persisted).toEqual({ Dsn: fallThrough(leaf, secrets) });
      expect(persisted).toEqual({ Dsn: OTHER });
    });

    it('for a literal frame that ITSELF equals a recorded plaintext (the scan rewrites the frame)', () => {
      const secrets = collapsedOnto(NAME_V1);
      recordResolvedPair(secrets, NAME, PW);
      const OTHER = '{{resolve:secretsmanager:frame/leaf:SecretString:host}}';
      secrets.set(SUFFIX, OTHER);
      recordResolvedPair(secrets, OTHER, SUFFIX);
      const leaf = `${PREFIX}${PW}${SUFFIX}`;

      const persisted = redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: EMBEDDED_SOURCE });

      expect(persisted).toEqual({ Dsn: fallThrough(leaf, secrets) });
      expect(persisted).toEqual({ Dsn: `${PREFIX}${NAME_V1}${OTHER}` });
    });

    it('for a needle that starts in the prefix and overlaps the middle (the scan\'s leftmost precedence)', () => {
      const secrets = collapsedOnto(NAME_V1);
      recordResolvedPair(secrets, NAME, PW);
      const overlapping = `app-svc:${PW.slice(0, 8)}`;
      const OTHER = '{{resolve:secretsmanager:overlap/leaf:SecretString:v}}';
      secrets.set(overlapping, OTHER);
      recordResolvedPair(secrets, OTHER, overlapping);
      const leaf = `${PREFIX}${PW}${SUFFIX}`;

      const persisted = redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: EMBEDDED_SOURCE });

      expect(persisted).toEqual({ Dsn: fallThrough(leaf, secrets) });
      expect(persisted).toEqual({ Dsn: SECRET_MASK });
    });

    it('for a middle that is itself a complete token (an already-redacted record)', () => {
      const secrets = collapsedOnto(NAME_V1);
      recordResolvedPair(secrets, NAME, PW);
      const leaf = `${PREFIX}${NAME}${SUFFIX}`;

      const persisted = redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: EMBEDDED_SOURCE });

      expect(persisted).toEqual({ Dsn: fallThrough(leaf, secrets) });
      expect(persisted).toEqual({ Dsn: leaf });
    });

    for (const [label, first, second] of [
      ['the matching value was recorded FIRST', PW, 'another-region-value'],
      ['the matching value was recorded LAST', 'another-region-value', PW],
    ] as const) {
      it(`for an expression this pass saw resolve to TWO values (${label})`, () => {
        const secrets = collapsedOnto(NAME_V1);
        recordResolvedPair(secrets, NAME, first);
        recordResolvedPair(secrets, NAME, second);
        const leaf = `${PREFIX}${PW}${SUFFIX}`;

        const persisted = redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: EMBEDDED_SOURCE });

        expect(persisted).toEqual({ Dsn: fallThrough(leaf, secrets) });
        expect(persisted).toEqual({ Dsn: `${PREFIX}${NAME_V1}${SUFFIX}` });
      });
    }

    it('for an EMPTY middle, even with hand-recorded evidence that the token resolved to nothing', () => {
      const secrets = collapsedOnto(NAME_V1);
      recordResolvedPair(secrets, NAME, '');
      const leaf = `${PREFIX}${SUFFIX}`;

      const persisted = redactSecretsForState({ Dsn: leaf }, secrets, { Dsn: EMBEDDED_SOURCE });

      expect(persisted).toEqual({ Dsn: redactSecretsForState(leaf, secrets) });
      expect(persisted).toEqual({ Dsn: leaf });
    });

    it('for a COPY of the map, which is not the pass that resolved anything', () => {
      const secrets = collapsedOnto(NAME_V1);
      recordResolvedPair(secrets, NAME, PW);
      const copy = new Map(secrets);
      const leaf = `${PREFIX}${PW}${SUFFIX}`;

      expect(redactSecretsForState({ Dsn: leaf }, copy, { Dsn: EMBEDDED_SOURCE })).toEqual({
        Dsn: fallThrough(leaf, copy),
      });
      expect(fallThrough(leaf, copy)).toBe(`${PREFIX}${NAME_V1}${SUFFIX}`);
    });
  });
});
