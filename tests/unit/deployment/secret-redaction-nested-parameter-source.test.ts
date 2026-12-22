import { describe, it, expect, beforeEach } from 'vite-plus/test';
import {
  clearRecordedSecretExpressions,
  crossStackSourceKey,
  isRecordedSecretExpression,
  isSameGenerationBag,
  MIN_NEEDLE_LENGTH,
  recordCrossStackExpression,
  recordResolvedPair,
  recordSecretExpression,
  recordNestedStackParameterExpressions,
  inheritNestedStackParameterAssociations,
  inheritedParameterExpression,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  type PathSourceRules,
  STATE_DERIVED_RULES,
  TEMPLATE_DERIVED_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

/**
 * Behaviour cases need both leaves in ONE collapsed bag; one leaf, or one per resource, passes
 * even when broken.
 */

const SECRET_ID = 'prod/db/cred';
/**
 * Two spellings of one reference (empty stage means AWSCURRENT); neither may be a substring of the
 * other.
 */
const EXPR_A = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:handoff::}}`;
const EXPR_B = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:handoff:AWSCURRENT:}}`;
const SHARED = 'sh4red-h4ndoff-pl4intext-2291';
/**
 * Must differ from the collapsed map's survivor (EXPR_B), or poisoning looks the same as
 * last-write-wins.
 */
const EXPR_C = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:handoff:AWSPREVIOUS:}}`;

const PARAM_A = 'SecretStageA';
const PARAM_B = 'SecretStageB';

const PARENT_SOURCE = {
  TemplateURL: 'https://s3.amazonaws.com/bucket/child.json',
  Parameters: { [PARAM_A]: EXPR_A, [PARAM_B]: EXPR_B },
};

const PARENT_RESOLVED = {
  TemplateURL: 'https://s3.amazonaws.com/bucket/child.json',
  Parameters: { [PARAM_A]: SHARED, [PARAM_B]: SHARED },
};

function collapsedParentBag(): RecordedSecretValues {
  // Record both pairs as the resolver does: the recorder refuses a token with no pair on record.
  const parent: RecordedSecretValues = new Map([[SHARED, EXPR_B]]);
  recordResolvedPair(parent, EXPR_A, SHARED);
  recordResolvedPair(parent, EXPR_B, SHARED);
  return parent;
}

function childBagFrom(parent: RecordedSecretValues): RecordedSecretValues {
  return new Map(parent);
}

const CHILD_SOURCE = { Value: { Ref: PARAM_A }, Description: { Ref: PARAM_B } };
const CHILD_RESOLVED = { Value: SHARED, Description: SHARED };

describe('crossStackSourceKey — the {Ref: <Param>} arm (#2291)', () => {
  it('keys two parameter names apart, and matches what the recorder writes', () => {
    const a = crossStackSourceKey({ Ref: PARAM_A });
    const b = crossStackSourceKey({ Ref: PARAM_B });
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a).not.toBe(b);
    expect(crossStackSourceKey({ Ref: PARAM_A })).toBe(a);
  });

  it('cannot be confused with the other arms, and refuses a non-literal name', () => {
    expect(crossStackSourceKey({ Ref: 'Child.Outputs.Pw' })).not.toBe(
      crossStackSourceKey({ 'Fn::GetAtt': 'Child.Outputs.Pw' })
    );
    expect(crossStackSourceKey({ Ref: 'Producer:Pw' })).not.toBe(
      crossStackSourceKey({ 'Fn::ImportValue': 'Producer:Pw' })
    );
    expect(crossStackSourceKey({ Ref: '' })).toBeUndefined();
    expect(crossStackSourceKey({ Ref: { 'Fn::Sub': '${Name}' } })).toBeUndefined();
    expect(crossStackSourceKey({ Ref: 42 })).toBeUndefined();
    expect(crossStackSourceKey({ Ref: PARAM_A, Extra: 1 })).toBeUndefined();
  });
});

describe('nested-stack parameter associations (#2291)', () => {
  it('gives each child leaf ITS OWN expression, out of a parent bag that has already collapsed', () => {
    const parent = collapsedParentBag();
    expect(parent.size).toBe(1);
    expect(parent.get(SHARED)).toBe(EXPR_B);

    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );

    const child = childBagFrom(parent);
    inheritNestedStackParameterAssociations(child, parent);

    const persisted = redactSecretsForState(CHILD_RESOLVED, child, CHILD_SOURCE) as Record<
      string,
      unknown
    >;
    expect(persisted['Value']).toBe(EXPR_A);
    expect(persisted['Description']).toBe(EXPR_B);
    expect(JSON.stringify(persisted)).not.toContain(SHARED);
  });

  it('collapses onto the survivor when the associations are NOT inherited (the pre-fix answer, kept as the discriminator)', () => {
    const parent = collapsedParentBag();
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );

    const child = childBagFrom(parent);
    const persisted = redactSecretsForState(CHILD_RESOLVED, child, CHILD_SOURCE) as Record<
      string,
      unknown
    >;
    expect(persisted['Value']).toBe(EXPR_B);
    expect(persisted['Description']).toBe(EXPR_B);
  });

  it('records nothing for a resource type that is not AWS::CloudFormation::Stack', () => {
    const parent = collapsedParentBag();
    recordNestedStackParameterExpressions(
      parent,
      'AWS::SSM::Parameter',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );
    const child = childBagFrom(parent);
    inheritNestedStackParameterAssociations(child, parent);

    const persisted = redactSecretsForState(CHILD_RESOLVED, child, CHILD_SOURCE) as Record<
      string,
      unknown
    >;
    expect(persisted['Value']).toBe(EXPR_B);
    expect(persisted['Description']).toBe(EXPR_B);
  });

  it('refuses a parameter that merely EMBEDS the secret, because no single expression describes it', () => {
    const EMBEDDED = `postgres://u:${SHARED}@host`;
    const parent = collapsedParentBag();
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      { Parameters: { [PARAM_A]: EMBEDDED } },
      { Parameters: { [PARAM_A]: { 'Fn::Sub': `postgres://u:${EXPR_A}@host` } } }
    );
    const child = childBagFrom(parent);
    inheritNestedStackParameterAssociations(child, parent);

    const persisted = redactSecretsForState(
      { Value: EMBEDDED },
      child,
      { Value: { Ref: PARAM_A } }
    ) as Record<string, unknown>;
    expect(persisted['Value']).toBe(`postgres://u:${EXPR_B}@host`);
  });

  it('never hands a TOKEN-SHAPED PLAINTEXT down as though it were its own expression (#1917)', () => {
    const TOKEN_SHAPED_PLAINTEXT = '{{resolve:secretsmanager:other/secret:SecretString:pw::}}';
    const parent: RecordedSecretValues = new Map([[TOKEN_SHAPED_PLAINTEXT, EXPR_B]]);
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      { Parameters: { [PARAM_A]: TOKEN_SHAPED_PLAINTEXT } },
      { Parameters: { [PARAM_A]: TOKEN_SHAPED_PLAINTEXT } }
    );
    const child = childBagFrom(parent);
    inheritNestedStackParameterAssociations(child, parent);

    const persisted = redactSecretsForState(
      { Value: TOKEN_SHAPED_PLAINTEXT },
      child,
      { Value: { Ref: PARAM_A } }
    ) as Record<string, unknown>;
    expect(persisted['Value']).toBe(EXPR_B);
  });

  it('refuses a SELF-REFERENTIAL secret, so a PLAINTEXT is never handed back as its own expression (#1917)', () => {
    // Assert on the association, not a redacted leaf: both halves are the same string, so the leaf
    // reads alike either way.
    const SELF = '{{resolve:secretsmanager:self/ref:SecretString:token::}}';
    const parent: RecordedSecretValues = new Map([[SELF, SELF]]);
    recordResolvedPair(parent, SELF, SELF);
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      { Parameters: { [PARAM_A]: SELF } },
      { Parameters: { [PARAM_A]: SELF } }
    );
    expect(inheritedParameterExpression(parent, PARAM_A, SELF)).toBeUndefined();
    const other: RecordedSecretValues = new Map([[SELF, EXPR_A]]);
    recordResolvedPair(other, EXPR_A, SELF);
    recordNestedStackParameterExpressions(
      other,
      'AWS::CloudFormation::Stack',
      { Parameters: { [PARAM_A]: SELF } },
      { Parameters: { [PARAM_A]: EXPR_A } }
    );
    expect(inheritedParameterExpression(other, PARAM_A, SELF)).toBe(EXPR_A);
  });

  it('COPIES a poisoned parent entry, so a later write on the child cannot certify it (#2291)', () => {
    // The later EXPR_C write (not the survivor EXPR_B) is what tells a copied poison entry from a
    // dropped one.
    const parent = collapsedParentBag();
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      { Parameters: { [PARAM_A]: SHARED } },
      { Parameters: { [PARAM_A]: EXPR_C } }
    );

    const child = childBagFrom(parent);
    inheritNestedStackParameterAssociations(child, parent);
    recordCrossStackExpression(child, crossStackSourceKey({ Ref: PARAM_A })!, EXPR_C, SHARED);

    const persisted = redactSecretsForState(CHILD_RESOLVED, child, CHILD_SOURCE) as Record<
      string,
      unknown
    >;
    expect(persisted['Value']).toBe(EXPR_B);
    expect(persisted['Value']).not.toBe(EXPR_C);
  });

  it('refuses a MISALIGNED bag: the association must be about the value being certified', () => {
    const parent = collapsedParentBag();
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );
    const OTHER_PLAINTEXT = 'a-completely-different-2291-password';
    const OTHER_EXPR = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:other::}}`;
    const child: RecordedSecretValues = new Map([[OTHER_PLAINTEXT, OTHER_EXPR]]);
    inheritNestedStackParameterAssociations(child, parent);

    const persisted = redactSecretsForState(
      { Value: OTHER_PLAINTEXT },
      child,
      { Value: { Ref: PARAM_A } }
    ) as Record<string, unknown>;
    expect(persisted['Value']).toBe(OTHER_EXPR);
  });

  it('poisons a parameter name seen against two different expressions, and both leaves fall back', () => {
    const parent = collapsedParentBag();
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );
    // EXPR_C differs from survivor EXPR_B so overwrite shows; it needs its pair, or it is refused
    // before it can poison.
    recordResolvedPair(parent, EXPR_C, SHARED);
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      { Parameters: { [PARAM_A]: SHARED } },
      { Parameters: { [PARAM_A]: EXPR_C } }
    );

    const child = childBagFrom(parent);
    inheritNestedStackParameterAssociations(child, parent);

    const persisted = redactSecretsForState(CHILD_RESOLVED, child, CHILD_SOURCE) as Record<
      string,
      unknown
    >;
    expect(persisted['Value']).toBe(EXPR_B);
    expect(persisted['Value']).not.toBe(EXPR_C);
    expect(persisted['Description']).toBe(EXPR_B);
    expect(inheritedParameterExpression(parent, PARAM_A, SHARED)).toBeUndefined();
    expect(inheritedParameterExpression(parent, PARAM_B, SHARED)).toBe(EXPR_B);
  });

  it('does not let a GRANDCHILD parameter of the same name poison the child leaf it inherited', () => {
    const parent = collapsedParentBag();
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );

    const child = childBagFrom(parent);
    inheritNestedStackParameterAssociations(child, parent);
    recordResolvedPair(child, EXPR_B, SHARED);
    recordNestedStackParameterExpressions(
      child,
      'AWS::CloudFormation::Stack',
      { Parameters: { [PARAM_A]: SHARED } },
      { Parameters: { [PARAM_A]: EXPR_B } }
    );
    // Positive control: without it the table-separation assertion below can pass vacuously.
    expect(inheritedParameterExpression(child, PARAM_A, SHARED)).toBe(EXPR_B);

    const persisted = redactSecretsForState(CHILD_RESOLVED, child, CHILD_SOURCE) as Record<
      string,
      unknown
    >;
    expect(persisted['Value']).toBe(EXPR_A);
    expect(persisted['Description']).toBe(EXPR_B);
    const grandchild = childBagFrom(child);
    inheritNestedStackParameterAssociations(grandchild, child);
    const grandchildPersisted = redactSecretsForState(
      { Value: SHARED },
      grandchild,
      { Value: { Ref: PARAM_A } }
    ) as Record<string, unknown>;
    expect(grandchildPersisted['Value']).toBe(EXPR_B);
  });

  it('carries a THREE-LEVEL chain per leaf: a child whose bag holds inherited ENTRIES but no PAIRS still certifies its grandchild row spelled {Ref} (#3090 review)', () => {
    const parent = collapsedParentBag();
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );
    const child = childBagFrom(parent);
    inheritNestedStackParameterAssociations(child, parent);
    recordNestedStackParameterExpressions(
      child,
      'AWS::CloudFormation::Stack',
      { Parameters: { GA: SHARED, GB: SHARED } },
      { Parameters: { GA: { Ref: PARAM_A }, GB: { Ref: PARAM_B } } }
    );
    expect(inheritedParameterExpression(child, 'GA', SHARED)).toBe(EXPR_A);
    expect(inheritedParameterExpression(child, 'GB', SHARED)).toBe(EXPR_B);
    const grandchild = childBagFrom(child);
    inheritNestedStackParameterAssociations(grandchild, child);
    const persisted = redactSecretsForState(
      { U: SHARED, V: SHARED },
      grandchild,
      { U: { Ref: 'GA' }, V: { Ref: 'GB' } }
    ) as Record<string, unknown>;
    expect(persisted['U']).toBe(EXPR_A);
    expect(persisted['V']).toBe(EXPR_B);
  });

  it('child bag: refusal 4 alone refuses a STRING-sourced row whose expression the map ties to an INHERITED plaintext while its own pair is clean (#3093 review)', () => {
    const INHERITED = 'inherited-plaintext-3093';
    const OWN = 'own-plaintext-3093';
    const child: RecordedSecretValues = new Map([
      [INHERITED, EXPR_A],
      [OWN, EXPR_B],
    ]);
    recordResolvedPair(child, EXPR_A, OWN);
    recordResolvedPair(child, EXPR_B, OWN);
    recordNestedStackParameterExpressions(
      child,
      'AWS::CloudFormation::Stack',
      { Parameters: { A: OWN, B: OWN } },
      { Parameters: { A: EXPR_A, B: EXPR_B } }
    );
    // Assert on the grandchild: the child's own table answers undefined with or without the
    // refusal under test.
    const grandchild: RecordedSecretValues = new Map([[OWN, EXPR_B]]);
    inheritNestedStackParameterAssociations(grandchild, child);
    const persisted = redactSecretsForState({ U: OWN, V: OWN }, grandchild, {
      U: { Ref: 'A' },
      V: { Ref: 'B' },
    }) as Record<string, unknown>;
    expect(persisted['U']).toBe(EXPR_B);
    expect(inheritedParameterExpression(child, 'B', OWN)).toBe(EXPR_B);
  });
});

describe('recordNestedStackParameterExpressions — the `rules` argument (#2291)', () => {
  /**
   * Probe with ssm references: secretsmanager ones count as secret by spelling and hide any
   * ruleset difference.
   */
  const SSM_EXPR_A = '{{resolve:ssm:/app/db/pw}}';
  const SSM_EXPR_B = '{{resolve:ssm:/app/db/pw-alias}}';
  const SSM_SHARED = 'ssm-sh4red-2291-pl4intext';

  beforeEach(() => {
    // The verdict store is process-wide; a sibling test file's record would make this pass for the
    // wrong reason.
    clearRecordedSecretExpressions();
  });

  function recordUnder(rules?: 'state-derived', paired = true): RecordedSecretValues {
    const parent: RecordedSecretValues = new Map([[SSM_SHARED, SSM_EXPR_B]]);
    if (paired) {
      recordResolvedPair(parent, SSM_EXPR_A, SSM_SHARED);
      recordResolvedPair(parent, SSM_EXPR_B, SSM_SHARED);
    }
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      { Parameters: { [PARAM_A]: SSM_SHARED, [PARAM_B]: SSM_SHARED } },
      { Parameters: { [PARAM_A]: SSM_EXPR_A, [PARAM_B]: SSM_EXPR_B } },
      ...(rules ? ([rules] as const) : ([] as const))
    );
    return parent;
  }

  it('certifies an unpinned ssm reference this pass RESOLVED under BOTH rulesets: the pair positions it through the span arm, and only the pin is withheld', () => {
    for (const rules of [undefined, 'state-derived' as const]) {
      const parent = recordUnder(rules);
      expect(inheritedParameterExpression(parent, PARAM_A, SSM_SHARED)).toBe(SSM_EXPR_A);
      expect(inheritedParameterExpression(parent, PARAM_B, SSM_SHARED)).toBe(SSM_EXPR_B);
    }
  });

  it('REFUSES it under BOTH rulesets when the pass recorded NO pair -- the bag no resolver populated (refusal 5, #3090)', () => {
    for (const rules of [undefined, 'state-derived' as const]) {
      const parent = recordUnder(rules, false);
      expect(inheritedParameterExpression(parent, PARAM_A, SSM_SHARED)).toBeUndefined();
      expect(inheritedParameterExpression(parent, PARAM_B, SSM_SHARED)).toBeUndefined();
      expect(inheritedParameterExpression(parent, PARAM_A, SSM_SHARED)).not.toBe(SSM_EXPR_B);
    }
  });

  it("does NOT record a raw PUBLIC ssm token whose plaintext COINCIDES with a held secret, on the whole-token walk under STATE_DERIVED_RULES (#3090, the reported shape)", () => {
    const PUBLIC = '{{resolve:ssm:/public/env}}';
    const parent: RecordedSecretValues = new Map([['prod', EXPR_A]]);
    recordResolvedPair(parent, EXPR_A, 'prod');
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      { Parameters: { Env: 'prod', Pw: 'prod' } },
      { Parameters: { Env: PUBLIC, Pw: EXPR_A } },
      'state-derived'
    );
    expect(inheritedParameterExpression(parent, 'Env', 'prod')).toBeUndefined();
    expect(inheritedParameterExpression(parent, 'Pw', 'prod')).toBe(EXPR_A);
    const child: RecordedSecretValues = new Map([['prod', EXPR_A]]);
    inheritNestedStackParameterAssociations(child, parent);
    const persisted = redactSecretsForState(
      { Value: 'prod', Pw: 'prod' },
      child,
      { Value: { Ref: 'Env' }, Pw: { Ref: 'Pw' } }
    ) as Record<string, unknown>;
    expect(persisted['Value']).not.toBe(PUBLIC);
    expect(persisted['Value']).toBe(EXPR_A);
    expect(persisted['Pw']).toBe(EXPR_A);
  });

  it('the two constants AGREE on a secretsmanager reference, which is why the ssm form is the probe', () => {
    const bySpelling = (rules?: 'state-derived'): string | unknown[] | undefined => {
      const parent = collapsedParentBag();
      recordNestedStackParameterExpressions(
        parent,
        'AWS::CloudFormation::Stack',
        PARENT_RESOLVED,
        PARENT_SOURCE,
        ...(rules ? ([rules] as const) : ([] as const))
      );
      return inheritedParameterExpression(parent, PARAM_A, SHARED);
    };
    expect(bySpelling()).toBe(EXPR_A);
    expect(bySpelling('state-derived')).toBe(EXPR_A);
  });
});

describe('inheritedParameterExpression — the DIFF side (#2291)', () => {
  it('answers per parameter, so the desired side matches what the persist side wrote', () => {
    const parent = collapsedParentBag();
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );
    expect(inheritedParameterExpression(parent, PARAM_A, SHARED)).toBe(EXPR_A);
    expect(inheritedParameterExpression(parent, PARAM_B, SHARED)).toBe(EXPR_B);
  });

  it('refuses an unknown parameter, a non-string value and a value the association is not about', () => {
    const parent = collapsedParentBag();
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );
    expect(inheritedParameterExpression(parent, 'NoSuchParam', SHARED)).toBeUndefined();
    expect(inheritedParameterExpression(parent, PARAM_A, 42)).toBeUndefined();
    expect(inheritedParameterExpression(parent, PARAM_A, '')).toBeUndefined();
    expect(inheritedParameterExpression(parent, PARAM_A, 'some-other-value')).toBeUndefined();
    expect(inheritedParameterExpression(new Map(), PARAM_A, SHARED)).toBeUndefined();
  });
});

describe('recordNestedStackParameterExpressions — the SUB-FLOOR CARRY (#2745)', () => {
  const PIN = 'q7';
  const PIN_TOKEN_A = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:pin::}}`;
  const PIN_TOKEN_B = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:pin:AWSCURRENT:}}`;
  const frame = (token: string): string => `port:${token}`;
  const NESTED = 'AWS::CloudFormation::Stack';

  function parentResolved(
    ...pairs: ReadonlyArray<readonly [token: string, plaintext: string]>
  ): RecordedSecretValues {
    const secrets: RecordedSecretValues = new Map();
    for (const [token, plaintext] of pairs) {
      secrets.set(plaintext, token);
      recordResolvedPair(secrets, token, plaintext);
    }
    return secrets;
  }

  /**
   * Mirrors the two arms of the production carry (whole value, or substring at or above the
   * floor); keep in sync.
   */
  function childBagFor(parent: RecordedSecretValues, leaves: Record<string, unknown>): RecordedSecretValues {
    const child: RecordedSecretValues = new Map();
    for (const value of Object.values(leaves)) {
      if (typeof value !== 'string') continue;
      for (const [plaintext, expression] of parent) {
        if (value === plaintext || (plaintext.length >= MIN_NEEDLE_LENGTH && value.includes(plaintext))) {
          child.set(plaintext, expression);
        }
      }
    }
    inheritNestedStackParameterAssociations(child, parent);
    return child;
  }

  function childPersist(
    parent: RecordedSecretValues,
    leaves: Record<string, unknown>,
    source: Record<string, unknown>
  ): Record<string, unknown> {
    return redactSecretsForState(leaves, childBagFor(parent, leaves), source) as Record<string, unknown>;
  }

  beforeEach(() => clearRecordedSecretExpressions());

  it('records the framed value as a WHOLE-VALUE entry of the parent bag, which the child carries and persists floorless', () => {
    const parent = parentResolved([PIN_TOKEN_A, PIN]);
    expect(PIN.length).toBeLessThan(MIN_NEEDLE_LENGTH);
    expect(redactSecretsForState(frame(PIN), parent)).toBe(frame(PIN));

    const resolved = { Parameters: { Pin: frame(PIN), Plain: 'hello' } };
    recordNestedStackParameterExpressions(parent, NESTED, resolved, {
      Parameters: { Pin: frame(PIN_TOKEN_A), Plain: 'hello' },
    });

    expect(parent.get(frame(PIN))).toBe(frame(PIN_TOKEN_A));
    expect(parent.size).toBe(2);
    expect(isRecordedSecretExpression(frame(PIN_TOKEN_A))).toBe(false);
    expect(isSameGenerationBag(resolved)).toBe(false);
    expect(isSameGenerationBag(resolved.Parameters)).toBe(false);

    const persisted = childPersist(
      parent,
      { Value: frame(PIN), Desc: 'hello' },
      { Value: { Ref: 'Pin' }, Desc: { Ref: 'Plain' } }
    );
    expect(persisted['Value']).toBe(frame(PIN_TOKEN_A));
    expect(persisted['Desc']).toBe('hello');
    const embedding = childPersist(
      parent,
      { Dsn: `x-${frame(PIN)}-y` },
      { Dsn: { 'Fn::Sub': 'x-${Pin}-y' } }
    );
    expect(embedding['Dsn']).toBe(`x-${frame(PIN_TOKEN_A)}-y`);
  });

  // Range and boundary are spelled out, not derived from MIN_NEEDLE_LENGTH, so a changed floor
  // fails the test.
  for (const middle of ['z', 'zz', 'zzz', 'zzzz'] as const) {
    const below = middle.length <= 3;
    it(`for a ${middle.length}-character middle: ${below ? 'entry written' : 'NO entry, the substring arm carries it'}`, () => {
      expect(middle.length < MIN_NEEDLE_LENGTH).toBe(below);
      const parent = parentResolved([PIN_TOKEN_A, middle]);
      recordNestedStackParameterExpressions(
        parent,
        NESTED,
        { Parameters: { Pin: frame(middle) } },
        { Parameters: { Pin: frame(PIN_TOKEN_A) } }
      );
      expect(parent.has(frame(middle))).toBe(below);
      expect(parent.size).toBe(below ? 2 : 1);
      const persisted = childPersist(parent, { Value: frame(middle) }, { Value: { Ref: 'Pin' } });
      expect(persisted['Value']).toBe(frame(PIN_TOKEN_A));
    });
  }

  it("records ONLY the survivor's frame as the ENTRY when two framed parameters share one middle, and each leaf's own frame as its ASSOCIATION, so both records stay per leaf (#3079)", () => {
    // Source order is deliberately the reverse of resolution order, to catch writing the last
    // framed parameter's frame.
    const parent = parentResolved([PIN_TOKEN_A, PIN], [PIN_TOKEN_B, PIN]);
    expect(parent.get(PIN)).toBe(PIN_TOKEN_B);
    const resolved = { Parameters: { Pin1: frame(PIN), Pin2: frame(PIN) } };
    const source = { Parameters: { Pin1: frame(PIN_TOKEN_B), Pin2: frame(PIN_TOKEN_A) } };

    recordNestedStackParameterExpressions(parent, NESTED, resolved, source);

    expect(parent.get(frame(PIN))).toBe(frame(PIN_TOKEN_B));
    expect([...parent.values()]).not.toContain(frame(PIN_TOKEN_A));
    expect(inheritedParameterExpression(parent, 'Pin1', frame(PIN))).toBe(frame(PIN_TOKEN_B));
    expect(inheritedParameterExpression(parent, 'Pin2', frame(PIN))).toBe(frame(PIN_TOKEN_A));

    const parentRecord = redactSecretsForState(
      structuredClone(resolved),
      parent,
      source
    , TEMPLATE_DERIVED_RULES, true
    ) as { Parameters: Record<string, unknown> };
    expect(parentRecord.Parameters['Pin1']).toBe(frame(PIN_TOKEN_B));
    expect(parentRecord.Parameters['Pin2']).toBe(frame(PIN_TOKEN_A));

    const persisted = childPersist(
      parent,
      { Value: frame(PIN), Description: frame(PIN) },
      { Value: { Ref: 'Pin1' }, Description: { Ref: 'Pin2' } }
    );
    expect(persisted['Value']).toBe(frame(PIN_TOKEN_B));
    expect(persisted['Description']).toBe(frame(PIN_TOKEN_A));

    const child: RecordedSecretValues = new Map([[frame(PIN), parent.get(frame(PIN))!]]);
    const collapsed = redactSecretsForState(
      { Value: frame(PIN), Description: frame(PIN) },
      child,
      { Value: { Ref: 'Pin1' }, Description: { Ref: 'Pin2' } }
    ) as Record<string, unknown>;
    expect(collapsed['Description']).toBe(frame(PIN_TOKEN_B));
  });

  it("with DIFFERENT frames over one middle, records BOTH frames as entries -- each value is spelled once, so (iii)'s second arm fires for the loser -- and the child persists each leaf's own frame (#3079)", () => {
    const parent = parentResolved([PIN_TOKEN_A, PIN], [PIN_TOKEN_B, PIN]);
    expect(parent.get(PIN)).toBe(PIN_TOKEN_B);
    const resolved = { Parameters: { Pin1: `port:${PIN}`, Pin2: `url:${PIN}` } };
    const source = { Parameters: { Pin1: `port:${PIN_TOKEN_A}`, Pin2: `url:${PIN_TOKEN_B}` } };

    recordNestedStackParameterExpressions(parent, NESTED, resolved, source);

    expect(parent.get(`url:${PIN}`)).toBe(`url:${PIN_TOKEN_B}`);
    expect(parent.get(`port:${PIN}`)).toBe(`port:${PIN_TOKEN_A}`);
    const parentRecord = redactSecretsForState(
      structuredClone(resolved),
      parent,
      source
    , TEMPLATE_DERIVED_RULES, true
    ) as { Parameters: Record<string, unknown> };
    expect(parentRecord.Parameters['Pin1']).toBe(`port:${PIN_TOKEN_A}`);
    expect(parentRecord.Parameters['Pin2']).toBe(`url:${PIN_TOKEN_B}`);
    const persisted = childPersist(
      parent,
      { Value: `port:${PIN}`, Description: `url:${PIN}` },
      { Value: { Ref: 'Pin1' }, Description: { Ref: 'Pin2' } }
    );
    expect(persisted['Value']).toBe(`port:${PIN_TOKEN_A}`);
    expect(persisted['Description']).toBe(`url:${PIN_TOKEN_B}`);
  });

  it("records a LOSER's entry when every spelling of its value carries the same token, and refuses it the moment a same-frame sibling carries another (#3079, (iii)'s second arm)", () => {
    const parent = parentResolved([PIN_TOKEN_A, PIN], [PIN_TOKEN_B, PIN]);
    const resolved = {
      Parameters: { Pin1: `port:${PIN}`, Pin2: `port:${PIN}`, Pin3: `url:${PIN}` },
    };
    const source = {
      Parameters: {
        Pin1: `port:${PIN_TOKEN_A}`,
        Pin2: `port:${PIN_TOKEN_A}`,
        Pin3: `url:${PIN_TOKEN_B}`,
      },
    };
    recordNestedStackParameterExpressions(parent, NESTED, resolved, source);
    expect(parent.get(`port:${PIN}`)).toBe(`port:${PIN_TOKEN_A}`);
    expect(parent.get(`url:${PIN}`)).toBe(`url:${PIN_TOKEN_B}`);
    const parentRecord = redactSecretsForState(
      structuredClone(resolved),
      parent,
      source
    , TEMPLATE_DERIVED_RULES, true
    ) as { Parameters: Record<string, unknown> };
    expect(parentRecord.Parameters['Pin1']).toBe(`port:${PIN_TOKEN_A}`);
    expect(parentRecord.Parameters['Pin2']).toBe(`port:${PIN_TOKEN_A}`);
    expect(parentRecord.Parameters['Pin3']).toBe(`url:${PIN_TOKEN_B}`);
    const persisted = childPersist(
      parent,
      { Value: `port:${PIN}`, Description: `port:${PIN}`, Url: `url:${PIN}` },
      { Value: { Ref: 'Pin1' }, Description: { Ref: 'Pin2' }, Url: { Ref: 'Pin3' } }
    );
    expect(persisted['Value']).toBe(`port:${PIN_TOKEN_A}`);
    expect(persisted['Description']).toBe(`port:${PIN_TOKEN_A}`);
    expect(persisted['Url']).toBe(`url:${PIN_TOKEN_B}`);
  });

  it('positions ONE child resource that consumes BOTH parameters per leaf, through the associations rather than the plaintext-keyed slot (#3079)', () => {
    const parent = parentResolved([PIN_TOKEN_A, PIN], [PIN_TOKEN_B, PIN]);
    const resolved = { Parameters: { Pin1: frame(PIN), Pin2: frame(PIN) } };
    const source = { Parameters: { Pin1: frame(PIN_TOKEN_B), Pin2: frame(PIN_TOKEN_A) } };
    recordNestedStackParameterExpressions(parent, NESTED, resolved, source);

    for (const slot of [frame(PIN_TOKEN_A), frame(PIN_TOKEN_B)]) {
      const child: RecordedSecretValues = new Map([[frame(PIN), slot]]);
      inheritNestedStackParameterAssociations(child, parent);
      const persisted = redactSecretsForState(
        { Value: frame(PIN), Description: frame(PIN) },
        child,
        { Value: { Ref: 'Pin1' }, Description: { Ref: 'Pin2' } }
      ) as Record<string, unknown>;
      expect(persisted['Value']).toBe(frame(PIN_TOKEN_B));
      expect(persisted['Description']).toBe(frame(PIN_TOKEN_A));
    }
  });

  it('refuses a value the row spells through a DIFFERENT frame or CONTAINS elsewhere, so the parent record keeps each leaf its own token (conditions (iv) and (v))', () => {
    const COLON_TOKEN = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:colonpin::}}`;
    const parent = parentResolved([PIN_TOKEN_A, PIN], [COLON_TOKEN, `:${PIN}`]);
    const resolved = { Parameters: { Pin1: `port:${PIN}`, Pin2: `port:${PIN}` } };
    const source = { Parameters: { Pin1: `port:${PIN_TOKEN_A}`, Pin2: `port${COLON_TOKEN}` } };

    recordNestedStackParameterExpressions(parent, NESTED, resolved, source);

    expect(parent.has(`port:${PIN}`)).toBe(false);
    expect(parent.size).toBe(2);
    const parentRecord = redactSecretsForState(
      structuredClone(resolved),
      parent,
      source
    , TEMPLATE_DERIVED_RULES, true
    ) as { Parameters: Record<string, unknown> };
    expect(parentRecord.Parameters['Pin1']).toBe(`port:${PIN_TOKEN_A}`);
    expect(parentRecord.Parameters['Pin2']).toBe(`port${COLON_TOKEN}`);

    const C_TOKEN = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:pin:AWSPREVIOUS:}}`;
    const three = parentResolved([PIN_TOKEN_A, PIN], [COLON_TOKEN, `:${PIN}`], [C_TOKEN, PIN]);
    const threeResolved = { Parameters: { Pin1: `port:${PIN}`, Pin2: `port:${PIN}`, Pin3: PIN } };
    const threeSource = {
      Parameters: { Pin1: `port:${PIN_TOKEN_A}`, Pin2: `port${COLON_TOKEN}`, Pin3: C_TOKEN },
    };
    recordNestedStackParameterExpressions(three, NESTED, threeResolved, threeSource);
    expect(three.has(`port:${PIN}`)).toBe(false);
    const threeRecord = redactSecretsForState(
      structuredClone(threeResolved),
      three,
      threeSource
    , TEMPLATE_DERIVED_RULES, true
    ) as { Parameters: Record<string, unknown> };
    expect(threeRecord.Parameters['Pin1']).toBe(`port:${PIN_TOKEN_A}`);
    expect(threeRecord.Parameters['Pin2']).toBe(`port${COLON_TOKEN}`);
    expect(threeRecord.Parameters['Pin3']).toBe(C_TOKEN);

    for (const [sibling, recorded] of [
      [`port:${PIN}`, false],
      [{ 'Fn::Join': ['', [{ Ref: 'AWS::NoValue' }, `port:${PIN_TOKEN_A}`]] }, false],
      [{ 'Fn::Sub': `port:${PIN_TOKEN_A}` }, true],
    ] as const) {
      const mixed = parentResolved([PIN_TOKEN_A, PIN]);
      recordNestedStackParameterExpressions(
        mixed,
        NESTED,
        { Parameters: { Pin1: `port:${PIN}`, Pin2: `port:${PIN}` } },
        { Parameters: { Pin1: `port:${PIN_TOKEN_A}`, Pin2: sibling } }
      );
      expect(mixed.get(`port:${PIN}`)).toBe(recorded ? `port:${PIN_TOKEN_A}` : undefined);
    }

    for (const two of [{ value: `x-port:${PIN}`, source: `x-port${COLON_TOKEN}` }, { value: `literal-port:${PIN}-end`, source: `literal-port:${PIN}-end` }]) {
      const row = parentResolved([PIN_TOKEN_A, PIN], [COLON_TOKEN, `:${PIN}`]);
      const rowResolved = { Parameters: { One: `port:${PIN}`, Two: two.value } };
      const rowSource = { Parameters: { One: `port:${PIN_TOKEN_A}`, Two: two.source } };
      recordNestedStackParameterExpressions(row, NESTED, rowResolved, rowSource);
      expect(row.has(`port:${PIN}`)).toBe(false);
      const rowRecord = redactSecretsForState(
        structuredClone(rowResolved),
        row,
        rowSource
      , TEMPLATE_DERIVED_RULES, true
      ) as { Parameters: Record<string, unknown> };
      expect(rowRecord.Parameters['One']).toBe(`port:${PIN_TOKEN_A}`);
      expect(rowRecord.Parameters['Two']).toBe(two.source);
    }
    const url = parentResolved([PIN_TOKEN_A, PIN]);
    recordNestedStackParameterExpressions(
      url,
      NESTED,
      { Parameters: { One: `port:${PIN}` }, TemplateURL: `https://bucket/port:${PIN}/child.json` },
      { Parameters: { One: `port:${PIN_TOKEN_A}` }, TemplateURL: `https://bucket/port:${PIN}/child.json` }
    );
    expect(url.has(`port:${PIN}`)).toBe(false);
    // These frames share concatenated prefix+suffix text, or a prefix, on purpose: they must not
    // merge into one.
    const BQ_TOKEN = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:bq::}}`;
    const QB_TOKEN = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:qb::}}`;
    const Q7X_TOKEN = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:q7x::}}`;
    for (const shape of [
      { value: 'abqbb', pairs: [[BQ_TOKEN, 'bq'], [QB_TOKEN, 'qb']] as const, sources: [`a${BQ_TOKEN}bb`, `ab${QB_TOKEN}b`] },
      { value: `p${PIN}x`, pairs: [[PIN_TOKEN_A, PIN], [Q7X_TOKEN, `${PIN}x`]] as const, sources: [`p${PIN_TOKEN_A}x`, `p${Q7X_TOKEN}`] },
    ]) {
      const bag = parentResolved(...shape.pairs);
      const shapeResolved = { Parameters: { Pin1: shape.value, Pin2: shape.value } };
      const shapeSource = { Parameters: { Pin1: shape.sources[0], Pin2: shape.sources[1] } };
      recordNestedStackParameterExpressions(bag, NESTED, shapeResolved, shapeSource);
      expect(bag.has(shape.value)).toBe(false);
      const shapeRecord = redactSecretsForState(
        structuredClone(shapeResolved),
        bag,
        shapeSource
      , TEMPLATE_DERIVED_RULES, true
      ) as { Parameters: Record<string, unknown> };
      expect(shapeRecord.Parameters['Pin1']).toBe(shape.sources[0]);
      expect(shapeRecord.Parameters['Pin2']).toBe(shape.sources[1]);
    }

    const PUBLIC_TOKEN = '{{resolve:ssm:public-pin}}';
    const withPublic = parentResolved([PIN_TOKEN_A, PIN]);
    const publicResolved = { Parameters: { One: `port:${PIN}`, Pub: `port:${PIN}` } };
    const publicSource = { Parameters: { One: `port:${PIN_TOKEN_A}`, Pub: `port:${PUBLIC_TOKEN}` } };
    recordNestedStackParameterExpressions(withPublic, NESTED, publicResolved, publicSource);
    expect(withPublic.has(`port:${PIN}`)).toBe(false);
    const publicRecord = redactSecretsForState(
      structuredClone(publicResolved),
      withPublic,
      publicSource
    , TEMPLATE_DERIVED_RULES, true
    ) as { Parameters: Record<string, unknown> };
    expect(publicRecord.Parameters['One']).toBe(`port:${PIN_TOKEN_A}`);
    expect(publicRecord.Parameters['Pub']).toBe(`port:${PIN}`);

    for (const list of [[`literal-port:${PIN}-end`], [`port:${PIN}`]]) {
      const withList = parentResolved([PIN_TOKEN_A, PIN]);
      recordNestedStackParameterExpressions(
        withList,
        NESTED,
        { Parameters: { One: `port:${PIN}`, Public: list } },
        { Parameters: { One: `port:${PIN_TOKEN_A}`, Public: list } }
      );
      expect(withList.has(`port:${PIN}`)).toBe(false);
    }
    const equalUrl = parentResolved([PIN_TOKEN_A, PIN]);
    const urlValue = `https://bucket/${PIN}.json`;
    const urlResolved = { Parameters: { Tpl: urlValue }, TemplateURL: urlValue };
    const urlSource = { Parameters: { Tpl: `https://bucket/${PIN_TOKEN_A}.json` }, TemplateURL: urlValue };
    recordNestedStackParameterExpressions(equalUrl, NESTED, urlResolved, urlSource);
    expect(equalUrl.has(urlValue)).toBe(false);
    const urlRecord = redactSecretsForState(
      structuredClone(urlResolved),
      equalUrl,
      urlSource
    , TEMPLATE_DERIVED_RULES, true
    ) as { Parameters: Record<string, unknown>; TemplateURL: unknown };
    expect(urlRecord.Parameters['Tpl']).toBe(`https://bucket/${PIN_TOKEN_A}.json`);
    expect(urlRecord.TemplateURL).toBe(urlValue);

    const twice = parentResolved([PIN_TOKEN_A, PIN]);
    recordNestedStackParameterExpressions(
      twice,
      NESTED,
      { Parameters: { Pin1: `port:${PIN}`, Pin2: `port:${PIN}` } },
      { Parameters: { Pin1: `port:${PIN_TOKEN_A}`, Pin2: `port:${PIN_TOKEN_A}` } }
    );
    expect(twice.get(`port:${PIN}`)).toBe(`port:${PIN_TOKEN_A}`);
  });

  it('is read by the child through the WHOLE-VALUE arm alone, shown on a framed value shorter than the floor in total', () => {
    // The whole framed value is below the floor, so only the whole-value arm can carry it.
    const tiny = `p${PIN}`;
    expect(tiny.length).toBeLessThan(MIN_NEEDLE_LENGTH);
    const parent = parentResolved([PIN_TOKEN_A, PIN]);
    recordNestedStackParameterExpressions(
      parent,
      NESTED,
      { Parameters: { Pin: tiny } },
      { Parameters: { Pin: `p${PIN_TOKEN_A}` } }
    );
    expect(parent.get(tiny)).toBe(`p${PIN_TOKEN_A}`);
    const persisted = childPersist(parent, { Value: tiny }, { Value: { Ref: 'Pin' } });
    expect(persisted['Value']).toBe(`p${PIN_TOKEN_A}`);
    const embedding = childPersist(parent, { Dsn: `x-${tiny}-y` }, { Dsn: { 'Fn::Sub': 'x-${Pin}-y' } });
    expect(embedding['Dsn']).toBe('***');

    const beside = parentResolved([PIN_TOKEN_A, PIN]);
    recordNestedStackParameterExpressions(
      beside,
      NESTED,
      { Parameters: { Pin: tiny, Other: `x-${tiny}-y` }, TemplateURL: `https://bucket/${tiny}/child.json` },
      { Parameters: { Pin: `p${PIN_TOKEN_A}`, Other: `x-${tiny}-y` }, TemplateURL: `https://bucket/${tiny}/child.json` }
    );
    expect(beside.get(tiny)).toBe(`p${PIN_TOKEN_A}`);
    const equal = parentResolved([PIN_TOKEN_A, PIN]);
    recordNestedStackParameterExpressions(
      equal,
      NESTED,
      { Parameters: { Pin: tiny }, TemplateURL: tiny },
      { Parameters: { Pin: `p${PIN_TOKEN_A}` }, TemplateURL: tiny }
    );
    expect(equal.has(tiny)).toBe(false);
    for (const [list, carried] of [
      [[tiny], false],
      [[`x-${tiny}-y`], true],
    ] as const) {
      const withList = parentResolved([PIN_TOKEN_A, PIN]);
      recordNestedStackParameterExpressions(
        withList,
        NESTED,
        { Parameters: { Pin: tiny, Public: [...list] } },
        { Parameters: { Pin: `p${PIN_TOKEN_A}`, Public: [...list] } }
      );
      expect(withList.get(tiny)).toBe(carried ? `p${PIN_TOKEN_A}` : undefined);
    }
    const nested = parentResolved([PIN_TOKEN_A, PIN]);
    recordNestedStackParameterExpressions(
      nested,
      NESTED,
      { Parameters: { Pin: tiny }, Tags: [{ Key: 'pin', Value: tiny }] },
      { Parameters: { Pin: `p${PIN_TOKEN_A}` }, Tags: [{ Key: 'pin', Value: tiny }] }
    );
    expect(nested.has(tiny)).toBe(false);

    const atFloor = `p${'z'.repeat(MIN_NEEDLE_LENGTH - 1)}`;
    expect(atFloor.length).toBe(MIN_NEEDLE_LENGTH);
    const contained = parentResolved([PIN_TOKEN_A, 'z'.repeat(MIN_NEEDLE_LENGTH - 1)]);
    const containedResolved = { Parameters: { Pin: atFloor, Other: `x-${atFloor}-y` } };
    const containedSource = { Parameters: { Pin: `p${PIN_TOKEN_A}`, Other: `x-${atFloor}-y` } };
    recordNestedStackParameterExpressions(contained, NESTED, containedResolved, containedSource);
    expect(contained.has(atFloor)).toBe(false);
    const containedRecord = redactSecretsForState(
      structuredClone(containedResolved),
      contained,
      containedSource
    , TEMPLATE_DERIVED_RULES, true
    ) as { Parameters: Record<string, unknown> };
    expect(containedRecord.Parameters['Other']).toBe(`x-${atFloor}-y`);
    const alone = parentResolved([PIN_TOKEN_A, 'z'.repeat(MIN_NEEDLE_LENGTH - 1)]);
    recordNestedStackParameterExpressions(
      alone,
      NESTED,
      { Parameters: { Pin: atFloor } },
      { Parameters: { Pin: `p${PIN_TOKEN_A}` } }
    );
    expect(alone.get(atFloor)).toBe(`p${PIN_TOKEN_A}`);
  });

  it('records under STATE_DERIVED_RULES too, which is what the replay call sites pass', () => {
    const parent = parentResolved([PIN_TOKEN_A, PIN]);
    recordNestedStackParameterExpressions(
      parent,
      NESTED,
      { Parameters: { Pin: frame(PIN) } },
      { Parameters: { Pin: frame(PIN_TOKEN_A) } },
      'state-derived'
    );
    expect(parent.get(frame(PIN))).toBe(frame(PIN_TOKEN_A));
  });

  it('writes NO association under STATE_DERIVED_RULES for a raw PUBLIC token the record kept, which that ruleset certifies WITHOUT a pair (#3079 review)', () => {
    const PUBLIC = '{{resolve:ssm:/public/env}}';
    const parent = parentResolved([PIN_TOKEN_A, PIN]); // No pair for PUBLIC, on purpose.
    recordNestedStackParameterExpressions(
      parent,
      NESTED,
      { Parameters: { Env: 'prod', Pin: frame(PIN) } },
      { Parameters: { Env: PUBLIC, Pin: frame(PIN_TOKEN_A) } },
      'state-derived'
    );
    expect(parent.has('prod')).toBe(false);
    const child: RecordedSecretValues = new Map([['prod', EXPR_C]]);
    inheritNestedStackParameterAssociations(child, parent);
    const persisted = redactSecretsForState({ Value: 'prod' }, child, {
      Value: { Ref: 'Env' },
    }) as Record<string, unknown>;
    expect(persisted['Value']).not.toBe(PUBLIC);
    expect(persisted['Value']).toBe(EXPR_C);
  });

  it('writes NO association under the TEMPLATE rules either for a secretsmanager whole token a bag no resolver populated never paired (#3079 review, round 2)', () => {
    const UNPAIRED = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:env::}}`;
    const parent = parentResolved([PIN_TOKEN_A, PIN]); // `prod` is deliberately never resolved here.
    recordNestedStackParameterExpressions(
      parent,
      NESTED,
      { Parameters: { Env: 'prod', Pin: frame(PIN) } },
      { Parameters: { Env: UNPAIRED, Pin: frame(PIN_TOKEN_A) } }
    );
    expect(parent.has('prod')).toBe(false);
    const child: RecordedSecretValues = new Map([['prod', EXPR_C]]);
    inheritNestedStackParameterAssociations(child, parent);
    const persisted = redactSecretsForState({ Value: 'prod' }, child, {
      Value: { Ref: 'Env' },
    }) as Record<string, unknown>;
    expect(persisted['Value']).not.toBe(UNPAIRED);
    expect(persisted['Value']).toBe(EXPR_C);
  });

  it('closes residual (a): ONE resource consuming both twins positions its Fn::Sub embedding by the placeholder\'s OWN frame, beside its bare {Ref} (#3079, #2320)', () => {
    const parent = parentResolved([PIN_TOKEN_A, PIN], [PIN_TOKEN_B, PIN]);
    const resolved = { Parameters: { Pin1: frame(PIN), Pin2: frame(PIN) } };
    const source = { Parameters: { Pin1: frame(PIN_TOKEN_B), Pin2: frame(PIN_TOKEN_A) } };
    recordNestedStackParameterExpressions(parent, NESTED, resolved, source);
    const child: RecordedSecretValues = new Map([[frame(PIN), frame(PIN_TOKEN_A)]]);
    inheritNestedStackParameterAssociations(child, parent);
    const persisted = redactSecretsForState(
      { Value: frame(PIN), Dsn: `x-${frame(PIN)}-y` },
      child,
      { Value: { Ref: 'Pin1' }, Dsn: { 'Fn::Sub': 'x-${Pin1}-y' } }
    ) as Record<string, unknown>;
    expect(persisted['Value']).toBe(frame(PIN_TOKEN_B));
    expect(persisted['Dsn']).toBe(`x-${frame(PIN_TOKEN_B)}-y`);
    expect(persisted['Dsn']).toBe(`x-${inheritedParameterExpression(parent, 'Pin1', frame(PIN))}-y`);
  });

  describe('writes nothing for', () => {
    const WORD_TOKEN = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:word::}}`;
    const REFUSALS: ReadonlyArray<
      readonly [
        label: string,
        resolved: unknown,
        source: unknown,
        extra?: ReadonlyArray<readonly [token: string, plaintext: string]>,
      ]
    > = [
      [
        "a whole-token source: the whole-value entry already exists and refusal 1's association covers it",
        PIN,
        PIN_TOKEN_A,
      ],
      [
        'a source with TWO spans, where which span produced which value is ambiguous',
        `port:${PIN}:${PIN}`,
        `port:${PIN_TOKEN_A}:${PIN_TOKEN_B}`,
        [[PIN_TOKEN_B, PIN]],
      ],
      [
        'an OBJECT-spelled source whose frame is not wholly literal',
        `port:us-east-1:${PIN}`,
        { 'Fn::Join': ['', ['port:', { Ref: 'AWS::Region' }, `:${PIN_TOKEN_A}`]] },
      ],
      ["a value that does not fit the source's frame", `PORT:${PIN}`, frame(PIN_TOKEN_A)],
      [
        'a value the pair table does not vouch for (the token resolved to something else)',
        frame('zz'),
        frame(PIN_TOKEN_A),
      ],
      [
        "a bag equal to its source (refusal 3's self-referential shape: the middle is itself a token)",
        frame(PIN_TOKEN_A),
        frame(PIN_TOKEN_A),
      ],
      [
        'a value another 4+ character needle already rewrites (the interference refusal)',
        frame(PIN),
        frame(PIN_TOKEN_A),
        [[WORD_TOKEN, 'port']],
      ],
    ];
    for (const [label, resolved, source, extra = []] of REFUSALS) {
      it(label, () => {
        const parent = parentResolved([PIN_TOKEN_A, PIN], ...extra);
        const before = new Map(parent);
        recordNestedStackParameterExpressions(
          parent,
          NESTED,
          { Parameters: { Pin: resolved } },
          { Parameters: { Pin: source } }
        );
        expect([...parent]).toEqual([...before]);
      });
    }

    it('a map NO RESOLVER populated (the entry without its pair): the position pass refuses, so the carry must too', () => {
      const parent: RecordedSecretValues = new Map([[PIN, PIN_TOKEN_A]]);
      recordNestedStackParameterExpressions(
        parent,
        NESTED,
        { Parameters: { Pin: frame(PIN) } },
        { Parameters: { Pin: frame(PIN_TOKEN_A) } }
      );
      expect([...parent]).toEqual([[PIN, PIN_TOKEN_A]]);
    });
  });

  describe('an OBJECT-spelled parameter source (#3062)', () => {
    const ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:prod/db-AbCdEf';
    const L2_TOKEN = `{{resolve:secretsmanager:${ARN}:SecretString:pin::}}`;
    const L2_JOIN = {
      'Fn::Join': ['', ['port:{{resolve:secretsmanager:', { Ref: 'Secret' }, ':SecretString:pin::}}']],
    };
    const ACCOUNT_TOKEN = '{{resolve:secretsmanager:cdkd-nested-secret-111111111111:SecretString:pinjoin::}}';
    const ACCOUNT_JOIN = {
      'Fn::Join': [
        '',
        ['port:{{resolve:secretsmanager:cdkd-nested-secret-', { Ref: 'AWS::AccountId' }, ':SecretString:pinjoin::}}'],
      ],
    };
    const SUB_2ARG = {
      'Fn::Sub': ['port:{{resolve:secretsmanager:${Arn}:SecretString:pin::}}', { Arn: { Ref: 'Secret' } }],
    };
    const SHAPES = [
      ['the L2 Fn::Join', L2_JOIN, L2_TOKEN],
      ["the integ fixture's Fn::Join (account Ref inside the token)", ACCOUNT_JOIN, ACCOUNT_TOKEN],
      ['a one-argument Fn::Sub', { 'Fn::Sub': frame(PIN_TOKEN_A) }, PIN_TOKEN_A],
      ['a two-argument Fn::Sub', SUB_2ARG, L2_TOKEN],
    ] as const;

    for (const [label, source, token] of SHAPES) {
      it(`records the framed value as a WHOLE-VALUE entry through ${label}, and the child persists the frame`, () => {
        const parent = parentResolved([token, PIN]);
        expect(redactSecretsForState(frame(PIN), parent)).toBe(frame(PIN));
        const resolved = { Parameters: { Pin: frame(PIN) } };
        const parentRecord = redactSecretsForState(
          structuredClone(resolved),
          parent,
          { Parameters: { Pin: source } }
        , TEMPLATE_DERIVED_RULES, true
        ) as { Parameters: Record<string, unknown> };
        expect(parentRecord.Parameters['Pin']).toBe(frame(token));

        recordNestedStackParameterExpressions(parent, NESTED, resolved, { Parameters: { Pin: source } });

        expect(parent.get(frame(PIN))).toBe(frame(token));
        expect(parent.size).toBe(2);
        expect(inheritedParameterExpression(parent, 'Pin', frame(PIN))).toBe(frame(token));
        const persisted = childPersist(parent, { Value: frame(PIN) }, { Value: { Ref: 'Pin' } });
        expect(persisted['Value']).toBe(frame(token));
      });
    }

    // Range is spelled out, not derived from the floor, so a changed floor fails the test.
    for (const middle of ['z', 'zz', 'zzz', 'zzzz'] as const) {
      const below = middle.length <= 3;
      it(`for a ${middle.length}-character middle through an Fn::Join: ${below ? 'entry written' : 'NO entry, the substring arm carries it'}`, () => {
        expect(middle.length < MIN_NEEDLE_LENGTH).toBe(below);
        const parent = parentResolved([L2_TOKEN, middle]);
        recordNestedStackParameterExpressions(
          parent,
          NESTED,
          { Parameters: { Pin: frame(middle) } },
          { Parameters: { Pin: L2_JOIN } }
        );
        expect(parent.has(frame(middle))).toBe(below);
        expect(parent.size).toBe(below ? 2 : 1);
        const persisted = childPersist(parent, { Value: frame(middle) }, { Value: { Ref: 'Pin' } });
        expect(persisted['Value']).toBe(frame(L2_TOKEN));
      });
    }

    // The object token names its own JSON key so its skeleton cannot also match the literal token.
    const TWIN_TOKEN = `{{resolve:secretsmanager:${ARN}:SecretString:pintwin::}}`;
    const TWIN_JOIN = {
      'Fn::Join': ['', ['port:{{resolve:secretsmanager:', { Ref: 'Secret' }, ':SecretString:pintwin::}}']],
    };
    for (const [order, pairs, survivor] of [
      ['the object token resolved last', [[PIN_TOKEN_A, PIN], [TWIN_TOKEN, PIN]], TWIN_TOKEN],
      ['the literal token resolved last', [[TWIN_TOKEN, PIN], [PIN_TOKEN_A, PIN]], PIN_TOKEN_A],
    ] as const) {
      it(`beside a literal twin over the same middle (${order}): the entry is the survivor's frame and each association its own`, () => {
        const parent = parentResolved(...pairs);
        expect(parent.get(PIN)).toBe(survivor);
        const resolved = { Parameters: { Lit: frame(PIN), Obj: frame(PIN) } };
        const source = { Parameters: { Lit: frame(PIN_TOKEN_A), Obj: TWIN_JOIN } };
        const before = redactSecretsForState(
          structuredClone(resolved),
          parent,
          source
        , TEMPLATE_DERIVED_RULES, true
        ) as { Parameters: Record<string, unknown> };
        expect(before.Parameters).toEqual({ Lit: frame(PIN_TOKEN_A), Obj: frame(TWIN_TOKEN) });

        recordNestedStackParameterExpressions(parent, NESTED, resolved, source);

        expect(parent.get(frame(PIN))).toBe(frame(survivor));
        expect(inheritedParameterExpression(parent, 'Lit', frame(PIN))).toBe(frame(PIN_TOKEN_A));
        expect(inheritedParameterExpression(parent, 'Obj', frame(PIN))).toBe(frame(TWIN_TOKEN));
        const parentRecord = redactSecretsForState(
          structuredClone(resolved),
          parent,
          source
        , TEMPLATE_DERIVED_RULES, true
        ) as { Parameters: Record<string, unknown> };
        expect(parentRecord.Parameters['Lit']).toBe(frame(PIN_TOKEN_A));
        expect(parentRecord.Parameters['Obj']).toBe(frame(TWIN_TOKEN));
        const persisted = childPersist(
          parent,
          { Value: frame(PIN), Description: frame(PIN) },
          { Value: { Ref: 'Lit' }, Description: { Ref: 'Obj' } }
        );
        expect(persisted['Value']).toBe(frame(PIN_TOKEN_A));
        expect(persisted['Description']).toBe(frame(TWIN_TOKEN));
      });
    }

    it('writes nothing for a map NO RESOLVER populated: the frame arm needs the pass-local pair, so the leaf is not rewritten', () => {
      const parent: RecordedSecretValues = new Map([[PIN, L2_TOKEN]]);
      recordNestedStackParameterExpressions(
        parent,
        NESTED,
        { Parameters: { Pin: frame(PIN) } },
        { Parameters: { Pin: L2_JOIN } }
      );
      expect([...parent]).toEqual([[PIN, L2_TOKEN]]);
    });

    // The two whole-value arms must write a non-survivor token: a survivor rewrite equals the
    // existing entry and hides the refusal.
    describe('per arm, a rewrite the recorder refuses writes no entry', () => {
      it("the SKELETON arm: a whole-token join matching ONE recorded expression, not the map's survivor", () => {
        const TWIN_WHOLE = {
          'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: 'Secret' }, ':SecretString:pintwin::}}']],
        };
        const parent = parentResolved([TWIN_TOKEN, PIN], [PIN_TOKEN_A, PIN]);
        recordSecretExpression(TWIN_TOKEN);
        expect(parent.get(PIN)).toBe(PIN_TOKEN_A);
        const bag = { Pin: PIN };
        expect(redactSecretsForState(bag, parent, { Pin: TWIN_WHOLE }, TEMPLATE_DERIVED_RULES, true)).toEqual({ Pin: TWIN_TOKEN });
        const before = [...parent];
        recordNestedStackParameterExpressions(
          parent,
          NESTED,
          { Parameters: { Pin: PIN } },
          { Parameters: { Pin: TWIN_WHOLE } }
        );
        expect([...parent]).toEqual(before);
      });

      it("the CROSS-STACK arm: an Fn::ImportValue associated with a token that is not the map's survivor", () => {
        const IMPORT = { 'Fn::ImportValue': 'SharedPin' };
        const parent = parentResolved([TWIN_TOKEN, PIN], [L2_TOKEN, PIN]);
        recordCrossStackExpression(parent, crossStackSourceKey(IMPORT)!, TWIN_TOKEN, PIN);
        expect(parent.get(PIN)).toBe(L2_TOKEN);
        const bag = { Pin: PIN };
        expect(redactSecretsForState(bag, parent, { Pin: IMPORT }, TEMPLATE_DERIVED_RULES, true)).toEqual({ Pin: TWIN_TOKEN });
        const before = [...parent];
        recordNestedStackParameterExpressions(
          parent,
          NESTED,
          { Parameters: { Pin: PIN } },
          { Parameters: { Pin: IMPORT } }
        );
        expect([...parent]).toEqual(before);
      });

      it('the VALUE SCAN: a 4+ character needle interfering with the frame', () => {
        const WORD_TOKEN = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:word::}}`;
        const parent = parentResolved([L2_TOKEN, PIN], [WORD_TOKEN, 'port']);
        const bag = { Pin: frame(PIN) };
        expect((redactSecretsForState(bag, parent, { Pin: L2_JOIN }, TEMPLATE_DERIVED_RULES, true) as Record<string, unknown>)['Pin']).toBe(
          `${WORD_TOKEN}:${PIN}`
        );
        const before = [...parent];
        recordNestedStackParameterExpressions(
          parent,
          NESTED,
          { Parameters: { Pin: frame(PIN) } },
          { Parameters: { Pin: L2_JOIN } }
        );
        expect([...parent]).toEqual(before);
      });
    });

    it("refuses an ssm token the frame arm matched, because a PUBLIC parameter's leaf reads as a recorded SecureString sibling's", () => {
      // Hand-built bag: no record of the leaf's own resolution, so the provenance arm has nothing
      // to certify on.
      const DEV = '{{resolve:ssm:/app/dev}}';
      const PUB_JOIN = { 'Fn::Join': ['', ['port:{{resolve:ssm:/app/', { Ref: 'Env' }, '}}']] };
      const parent = parentResolved([DEV, PIN]);
      const resolved = { Parameters: { Pub: frame(PIN) } };
      const source = { Parameters: { Pub: PUB_JOIN } };
      const parentRecord = redactSecretsForState(
        structuredClone(resolved),
        parent,
        source
      , TEMPLATE_DERIVED_RULES, true
      ) as { Parameters: Record<string, unknown> };
      expect(parentRecord.Parameters['Pub']).toBe(frame(DEV));
      const before = [...parent];

      recordNestedStackParameterExpressions(parent, NESTED, resolved, source);

      expect([...parent]).toEqual(before);
      expect(inheritedParameterExpression(parent, 'Pub', frame(PIN))).toBeUndefined();
      const persisted = childPersist(parent, { Value: frame(PIN) }, { Value: { Ref: 'Pub' } });
      expect(persisted['Value']).toBe('***');
    });

    it('writes nothing for an object leaf beside a PLAIN LITERAL equal to its value (condition (iv))', () => {
      const parent = parentResolved([L2_TOKEN, PIN]);
      const resolved = { Parameters: { Obj: frame(PIN), Lit: frame(PIN) } };
      const source = { Parameters: { Obj: L2_JOIN, Lit: frame(PIN) } };
      const before = redactSecretsForState(
        structuredClone(resolved),
        parent,
        source
      , TEMPLATE_DERIVED_RULES, true
      ) as { Parameters: Record<string, unknown> };
      expect(before.Parameters).toEqual({ Obj: frame(L2_TOKEN), Lit: frame(PIN) });
      recordNestedStackParameterExpressions(parent, NESTED, resolved, source);
      expect(parent.has(frame(PIN))).toBe(false);
      const parentRecord = redactSecretsForState(
        structuredClone(resolved),
        parent,
        source
      , TEMPLATE_DERIVED_RULES, true
      ) as { Parameters: Record<string, unknown> };
      expect(parentRecord.Parameters['Lit']).toBe(frame(PIN));
    });

    it('writes nothing for an object leaf when a LIST sibling or the TemplateURL equals its value (condition (v))', () => {
      const withList = parentResolved([L2_TOKEN, PIN]);
      const positionedList = redactSecretsForState(
        { Parameters: { Obj: frame(PIN), Public: [frame(PIN)] } },
        withList,
        { Parameters: { Obj: L2_JOIN, Public: [frame(PIN)] } }
      , TEMPLATE_DERIVED_RULES, true
      ) as { Parameters: Record<string, unknown> };
      expect(positionedList.Parameters['Obj']).toBe(frame(L2_TOKEN));
      recordNestedStackParameterExpressions(
        withList,
        NESTED,
        { Parameters: { Obj: frame(PIN), Public: [frame(PIN)] } },
        { Parameters: { Obj: L2_JOIN, Public: [frame(PIN)] } }
      );
      expect(withList.has(frame(PIN))).toBe(false);
      const withUrl = parentResolved([L2_TOKEN, PIN]);
      const positionedUrl = redactSecretsForState(
        { Parameters: { Obj: frame(PIN) }, TemplateURL: frame(PIN) },
        withUrl,
        { Parameters: { Obj: L2_JOIN }, TemplateURL: frame(PIN) }
      , TEMPLATE_DERIVED_RULES, true
      ) as { Parameters: Record<string, unknown> };
      expect(positionedUrl.Parameters['Obj']).toBe(frame(L2_TOKEN));
      recordNestedStackParameterExpressions(
        withUrl,
        NESTED,
        { Parameters: { Obj: frame(PIN) }, TemplateURL: frame(PIN) },
        { Parameters: { Obj: L2_JOIN }, TemplateURL: frame(PIN) }
      );
      expect(withUrl.has(frame(PIN))).toBe(false);
    });

    it("records a LONE object leaf whose token LOST the slot, through (iii)'s second arm", () => {
      const parent = parentResolved([TWIN_TOKEN, PIN], [PIN_TOKEN_A, PIN]);
      expect(parent.get(PIN)).toBe(PIN_TOKEN_A);
      recordNestedStackParameterExpressions(
        parent,
        NESTED,
        { Parameters: { Obj: frame(PIN) } },
        { Parameters: { Obj: TWIN_JOIN } }
      );
      expect(parent.get(frame(PIN))).toBe(frame(TWIN_TOKEN));
    });

    it('records under STATE_DERIVED_RULES too: a rollback replay can pass a record cdkd import left holding raw intrinsics', () => {
      const parent = parentResolved([L2_TOKEN, PIN]);
      recordNestedStackParameterExpressions(
        parent,
        NESTED,
        { Parameters: { Pin: frame(PIN) } },
        { Parameters: { Pin: L2_JOIN } },
        'state-derived'
      );
      expect(parent.get(frame(PIN))).toBe(frame(L2_TOKEN));
    });

    for (const [label, source] of [
      ['an Fn::Join whose service is a Ref', { 'Fn::Join': ['', ['port:{{resolve:', { Ref: 'Svc' }, '}}']] }],
      ['an Fn::Sub whose service is a ${} variable', { 'Fn::Sub': 'port:{{resolve:${Svc}}}' }],
      [
        'an Fn::Join whose service is a Ref beside a literal SecretString tail',
        { 'Fn::Join': ['', ['port:{{resolve:', { Ref: 'Svc' }, ':SecretString:pin::}}']] },
      ],
      [
        'an Fn::Join whose Ref sits inside the service prefix',
        { 'Fn::Join': ['', ['port:{{resolve:', { Ref: 'Pfx' }, 'secretsmanager:prod/db/cred:SecretString:pin::}}']] },
      ],
    ] as const) {
      it(`refuses ${label}, though the frame arm wrote a secretsmanager sibling's reference`, () => {
        const parent = parentResolved([PIN_TOKEN_A, PIN]);
        const resolved = { Parameters: { Pub: frame(PIN) } };
        const sources = { Parameters: { Pub: source } };
        const parentRecord = redactSecretsForState(
          structuredClone(resolved),
          parent,
          sources
        , TEMPLATE_DERIVED_RULES, true
        ) as { Parameters: Record<string, unknown> };
        expect(parentRecord.Parameters['Pub']).toBe(frame(PIN_TOKEN_A));
        const before = [...parent];

        recordNestedStackParameterExpressions(parent, NESTED, resolved, sources);

        expect([...parent]).toEqual(before);
        expect(inheritedParameterExpression(parent, 'Pub', frame(PIN))).toBeUndefined();
      });
    }

    it('records an ssm-secure frame, whose service is spelled secret and which the resolver never resolves as public', () => {
      const SECURE = '{{resolve:ssm-secure:/app/pin}}';
      const SECURE_JOIN = { 'Fn::Join': ['', ['port:{{resolve:ssm-secure:/app/', { Ref: 'Name' }, '}}']] };
      const parent = parentResolved([SECURE, PIN]);
      const parentRecord = redactSecretsForState(
        { Parameters: { Pin: frame(PIN) } },
        parent,
        { Parameters: { Pin: SECURE_JOIN } }
      , TEMPLATE_DERIVED_RULES, true
      ) as { Parameters: Record<string, unknown> };
      expect(parentRecord.Parameters['Pin']).toBe(frame(SECURE));
      recordNestedStackParameterExpressions(
        parent,
        NESTED,
        { Parameters: { Pin: frame(PIN) } },
        { Parameters: { Pin: SECURE_JOIN } }
      );
      expect(parent.get(frame(PIN))).toBe(frame(SECURE));
    });

    it('counts a refused ssm object leaf as UNFRAMED, so a same-value literal sibling cannot take the entry for it', () => {
      const DEV = '{{resolve:ssm:/app/dev}}';
      const PUB_JOIN = { 'Fn::Join': ['', ['port:{{resolve:ssm:/app/', { Ref: 'Env' }, '}}']] };
      const parent = parentResolved([DEV, PIN], [PIN_TOKEN_A, PIN]);
      const before = redactSecretsForState(
        { Parameters: { Pub: frame(PIN), Lit: frame(PIN) } },
        parent,
        { Parameters: { Pub: PUB_JOIN, Lit: frame(PIN_TOKEN_A) } }
      , TEMPLATE_DERIVED_RULES, true
      ) as { Parameters: Record<string, unknown> };
      expect(before.Parameters).toEqual({ Pub: frame(DEV), Lit: frame(PIN_TOKEN_A) });
      recordNestedStackParameterExpressions(
        parent,
        NESTED,
        { Parameters: { Pub: frame(PIN), Lit: frame(PIN) } },
        { Parameters: { Pub: PUB_JOIN, Lit: frame(PIN_TOKEN_A) } }
      );
      expect(parent.has(frame(PIN))).toBe(false);
    });

    it('treats an object source that renders NO token as unframed, though the value scan rewrote the leaf', () => {
      const WORD = 'abcdword';
      const WORD_TOKEN = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:word::}}`;
      const parent = parentResolved([WORD_TOKEN, WORD]);
      const resolved = { Parameters: { Name: WORD } };
      const source = { Parameters: { Name: { 'Fn::Join': ['', [{ Ref: 'Prefix' }, 'word']] } } };
      const positioned = redactSecretsForState(
        structuredClone(resolved),
        parent,
        source
      , TEMPLATE_DERIVED_RULES, true
      ) as { Parameters: Record<string, unknown> };
      expect(positioned.Parameters['Name']).toBe(WORD_TOKEN);
      const before = [...parent];

      expect(() => recordNestedStackParameterExpressions(parent, NESTED, resolved, source)).not.toThrow();

      expect([...parent]).toEqual(before);
    });
  });
});
