import { describe, it, expect, afterEach } from 'vite-plus/test';
import {
  clearRecordedSecretExpressions,
  recordSecretExpression,
  recordNestedStackParameterExpressions,
  recordResolvedPair,
  inheritNestedStackParameterAssociations,
  inheritedParameterExpression,
  recordInheritedParameterRead,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  STATE_DERIVED_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

const SECRET_ID = 'prod/db/cred';
/**
 * Neither expression may be a substring of the other, so an assertion naming one cannot be
 * satisfied by the other.
 */
const EXPR_A = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:listarm::}}`;
const EXPR_B = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:listarm:AWSCURRENT:}}`;
const SHARED = 'sh4red-l1st-pl4intext-2327';

const PARAM_A = 'SecretListA';
const PARAM_B = 'SecretListB';

const PARENT_SOURCE = {
  TemplateURL: 'https://s3.amazonaws.com/bucket/child.json',
  Parameters: { [PARAM_A]: EXPR_A, [PARAM_B]: EXPR_B },
};

const PARENT_RESOLVED = {
  TemplateURL: 'https://s3.amazonaws.com/bucket/child.json',
  Parameters: { [PARAM_A]: SHARED, [PARAM_B]: SHARED },
};

function collapsedParentBag(): RecordedSecretValues {
  const parent: RecordedSecretValues = new Map([[SHARED, EXPR_B]]);
  recordResolvedPair(parent, EXPR_A, SHARED);
  recordResolvedPair(parent, EXPR_B, SHARED);
  return parent;
}

function childBagFrom(parent: RecordedSecretValues): RecordedSecretValues {
  const survivor = parent.get(SHARED);
  return survivor === undefined ? new Map() : new Map([[SHARED, survivor]]);
}

function recordedParent(): RecordedSecretValues {
  const parent = collapsedParentBag();
  recordNestedStackParameterExpressions(
    parent,
    'AWS::CloudFormation::Stack',
    PARENT_RESOLVED,
    PARENT_SOURCE
  );
  return parent;
}

/**
 * Not `new Map(parent)`: production gives the child one entry per plaintext, holding the
 * last-resolved parameter's expression.
 */
function wiredChild(
  parent: RecordedSecretValues,
  lastResolved: string = PARAM_B
): RecordedSecretValues {
  const child: RecordedSecretValues = new Map();
  const order = lastResolved === PARAM_A ? [PARAM_B, PARAM_A] : [PARAM_A, PARAM_B];
  const survivor = parent.get(SHARED);
  if (survivor !== undefined) {
    for (const name of order) {
      const own = inheritedParameterExpression(parent, name, SHARED);
      child.set(SHARED, typeof own === 'string' ? own : survivor);
      recordInheritedParameterRead(child, parent, name);
    }
  }
  inheritNestedStackParameterAssociations(child, parent);
  return child;
}

const CHILD_SOURCE = { AList: { Ref: PARAM_A }, BList: { Ref: PARAM_B } };

afterEach(() => {
  clearRecordedSecretExpressions();
});

describe('list-valued nested-stack parameter leaves (#2327)', () => {
  it('gives each list leaf ITS OWN expression, out of a parent bag that has already collapsed', () => {
    const parent = recordedParent();
    expect(parent.size).toBe(1);
    expect(parent.get(SHARED)).toBe(EXPR_B);

    const persisted = redactSecretsForState(
      { AList: [SHARED], BList: [SHARED] },
      wiredChild(parent),
      CHILD_SOURCE
    ) as Record<string, unknown>;

    expect(persisted['AList']).toEqual([EXPR_A]);
    expect(persisted['BList']).toEqual([EXPR_B]);
    expect(JSON.stringify(persisted)).not.toContain(SHARED);
  });

  it('collapses onto the survivor when the associations are NOT inherited (the pre-fix answer, kept as the discriminator)', () => {
    const parent = recordedParent();
    const persisted = redactSecretsForState(
      { AList: [SHARED], BList: [SHARED] },
      childBagFrom(parent),
      CHILD_SOURCE
    ) as Record<string, unknown>;

    expect(persisted['AList']).toEqual([EXPR_B]);
    expect(persisted['BList']).toEqual([EXPR_B]);
  });

  it('is not gated on `rules` — the replay walk certifies the same way', () => {
    const parent = recordedParent();
    const persisted = redactSecretsForState(
      { AList: [SHARED], BList: [SHARED] },
      wiredChild(parent),
      CHILD_SOURCE,
      STATE_DERIVED_RULES
    ) as Record<string, unknown>;

    expect(persisted['AList']).toEqual([EXPR_A]);
    expect(persisted['BList']).toEqual([EXPR_B]);
  });

  it('certifies by element IDENTITY, not by index — a multi-element list keeps its length, order and public elements', () => {
    const parent = recordedParent();
    const persisted = redactSecretsForState(
      {
        AList: ['sg-public-first', SHARED, 'sg-public-last'],
        BList: [SHARED, 'sg-public-only'],
      },
      wiredChild(parent),
      CHILD_SOURCE
    ) as Record<string, unknown>;

    expect(persisted['AList']).toEqual(['sg-public-first', EXPR_A, 'sg-public-last']);
    expect(persisted['BList']).toEqual([EXPR_B, 'sg-public-only']);
  });

  it('fabricates nothing: an element the conditions cannot reach keeps the answer the value scan gives it', () => {
    const parent = recordedParent();
    const embedded = `postgres://u:${SHARED}@host`;
    const persisted = redactSecretsForState(
      { AList: [SHARED, embedded] },
      wiredChild(parent),
      CHILD_SOURCE
    ) as Record<string, unknown>;

    const out = persisted['AList'] as unknown[];
    expect(out).toHaveLength(2);
    expect(out[0]).toBe(EXPR_A);
    expect(out[1]).toBe(`postgres://u:${EXPR_B}@host`);
    expect(out[1]).not.toContain(EXPR_A);
  });

  it('REFUSES a non-string element rather than descending into it', () => {
    const parent = recordedParent();
    const persisted = redactSecretsForState(
      { AList: [{ Nested: SHARED }] },
      wiredChild(parent),
      CHILD_SOURCE
    ) as Record<string, unknown>;

    expect(persisted['AList']).toEqual([{ Nested: EXPR_B }]);
  });

  it('REFUSES the skeleton pass element-wise: an array beside an Fn::Join is a shape divergence, not a position', () => {
    // Without this the skeleton finds no candidate and refuses on its own, leaving the arm under
    // test unexercised.
    recordSecretExpression(EXPR_A);
    const parent = recordedParent();
    const persisted = redactSecretsForState(
      { Joined: [SHARED] },
      wiredChild(parent),
      { Joined: { 'Fn::Join': ['', [EXPR_A]] } }
    ) as Record<string, unknown>;

    expect(persisted['Joined']).toEqual([EXPR_B]);
    expect(persisted['Joined']).not.toEqual([EXPR_A]);
  });

  it('changes nothing on the unchanged-resource path, where the bag is empty by construction', () => {
    const parent = recordedParent();
    const emptyChild: RecordedSecretValues = new Map();
    inheritNestedStackParameterAssociations(emptyChild, parent);
    const bag = { AList: ['sg-public-first', 'sg-public-last'] };

    const persisted = redactSecretsForState(bag, emptyChild, CHILD_SOURCE) as Record<
      string,
      unknown
    >;
    // `toBe`, not `toEqual`: the unchanged array must be returned by identity.
    expect(persisted['AList']).toBe(bag.AList);
  });
});

describe('#2327 persist/diff parity', () => {
  it('THE DISCRIMINATOR: both halves produce the SAME expression per leaf, and the two leaves DIFFER', () => {
    const parent = recordedParent();
    const child = wiredChild(parent, PARAM_A);
    expect(child.get(SHARED)).not.toBe(parent.get(SHARED));

    const persisted = redactSecretsForState(
      { AList: [SHARED], BList: [SHARED] },
      child,
      CHILD_SOURCE
    ) as Record<string, unknown>;

    const desiredA = inheritedParameterExpression(parent, PARAM_A, [SHARED]);
    const desiredB = inheritedParameterExpression(parent, PARAM_B, [SHARED]);

    expect(desiredA).toEqual(persisted['AList']);
    expect(desiredB).toEqual(persisted['BList']);

    expect(desiredA).not.toEqual(desiredB);
    expect(desiredA).toEqual([EXPR_A]);
    expect(desiredB).toEqual([EXPR_B]);
  });

  it('THE #2327 REVIEW BLOCKER: the two-regions shape cannot certify on one side and refuse on the other', () => {
    const parent: RecordedSecretValues = new Map([
      [SHARED, EXPR_B],
      ['a-different-plaintext-2327', EXPR_A],
    ]);
    recordResolvedPair(parent, EXPR_B, SHARED);
    recordResolvedPair(parent, EXPR_A, 'a-different-plaintext-2327');
    recordResolvedPair(parent, EXPR_A, SHARED);
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );
    expect(inheritedParameterExpression(parent, PARAM_B, [SHARED])).toEqual([EXPR_B]);

    for (const last of [PARAM_A, PARAM_B]) {
      const child = wiredChild(parent, last);
      const persisted = redactSecretsForState(
        { AList: [SHARED], BList: [SHARED] },
        child,
        CHILD_SOURCE
      ) as Record<string, unknown>;
      for (const [name, key] of [
        [PARAM_A, 'AList'],
        [PARAM_B, 'BList'],
      ] as const) {
        const desired =
          inheritedParameterExpression(parent, name, [SHARED]) ??
          redactSecretsForState([SHARED], parent);
        expect(desired, `${name} with ${last} resolved last`).toEqual(persisted[key]);
      }
      expect(persisted['AList']).toEqual([EXPR_B]);
    }
  });

  it('REFUSAL 4 also fires through the CONFLICTING-plaintext symbol, not only a plain mismatch', () => {
    const parent: RecordedSecretValues = new Map([
      [SHARED, EXPR_B],
      ['a-different-plaintext-2327', EXPR_A],
      ['third-plaintext-2327', EXPR_A],
    ]);
    recordResolvedPair(parent, EXPR_B, SHARED);
    recordResolvedPair(parent, EXPR_A, 'a-different-plaintext-2327');
    recordResolvedPair(parent, EXPR_A, 'third-plaintext-2327');
    recordResolvedPair(parent, EXPR_A, SHARED);
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );

    for (const last of [PARAM_A, PARAM_B]) {
      const child = wiredChild(parent, last);
      const persisted = redactSecretsForState(
        { AList: [SHARED], BList: [SHARED] },
        child,
        CHILD_SOURCE
      ) as Record<string, unknown>;
      for (const [name, key] of [
        [PARAM_A, 'AList'],
        [PARAM_B, 'BList'],
      ] as const) {
        const desired =
          inheritedParameterExpression(parent, name, [SHARED]) ??
          redactSecretsForState([SHARED], parent);
        expect(desired, `${name} with ${last} resolved last`).toEqual(persisted[key]);
      }
      expect(persisted['AList']).toEqual([EXPR_B]);
      expect(inheritedParameterExpression(parent, PARAM_B, [SHARED])).toEqual([EXPR_B]);
      expect(inheritedParameterExpression(parent, PARAM_A, [SHARED])).toBeUndefined();
    }
  });

  it('#2349 shape 1: an EMBEDDING element persists what the diff side binds, whichever parameter resolved last', () => {
    // Assert both `lastResolved` settings: under `PARAM_B` alone the case passes even with the
    // defect.
    const parent = recordedParent();
    const embedded = `postgres://u:${SHARED}@host`;
    const desired =
      inheritedParameterExpression(parent, PARAM_A, [embedded]) ??
      redactSecretsForState([embedded], parent);
    expect(desired).toEqual([`postgres://u:${EXPR_B}@host`]);

    for (const last of [PARAM_A, PARAM_B]) {
      const child = wiredChild(parent, last);
      const persisted = redactSecretsForState(
        { AList: [embedded] },
        child,
        CHILD_SOURCE
      ) as Record<string, unknown>;
      expect(persisted['AList'], `${last} resolved last`).toEqual(desired);
      expect(JSON.stringify(persisted)).not.toContain(SHARED);
    }
  });

  it('#2349 shape 2: a BARE element agrees with the diff side when refusal 4 fires for one parameter and not its sibling', () => {
    const parent: RecordedSecretValues = new Map([
      [SHARED, EXPR_B],
      ['a-different-plaintext-2327', EXPR_B],
    ]);
    recordResolvedPair(parent, EXPR_B, SHARED);
    recordResolvedPair(parent, EXPR_B, 'a-different-plaintext-2327');
    recordResolvedPair(parent, EXPR_A, SHARED);
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );
    expect(inheritedParameterExpression(parent, PARAM_B, [SHARED])).toBeUndefined();
    expect(inheritedParameterExpression(parent, PARAM_A, [SHARED])).toEqual([EXPR_A]);
    const desiredB = redactSecretsForState([SHARED], parent);
    expect(desiredB).toEqual([EXPR_B]);

    for (const last of [PARAM_A, PARAM_B]) {
      const child = wiredChild(parent, last);
      const persisted = redactSecretsForState(
        { AList: [SHARED], BList: [SHARED] },
        child,
        CHILD_SOURCE
      ) as Record<string, unknown>;
      expect(persisted['BList'], `${last} resolved last`).toEqual(desiredB);
      expect(persisted['AList'], `${last} resolved last`).toEqual([EXPR_A]);
      if (last === PARAM_A) {
        expect(redactSecretsForState([SHARED], child)).toEqual([EXPR_A]);
      }
    }
  });

  it('keeps the SCALAR answer byte-identical, so the #2291 mechanism is untouched', () => {
    const parent = recordedParent();
    expect(inheritedParameterExpression(parent, PARAM_A, SHARED)).toBe(EXPR_A);
    expect(inheritedParameterExpression(parent, PARAM_B, SHARED)).toBe(EXPR_B);
  });

  it('refuses an unknown parameter, a non-list non-string value, and a value the association is not about', () => {
    const parent = recordedParent();
    expect(inheritedParameterExpression(parent, 'NoSuchParam', [SHARED])).toBeUndefined();
    expect(inheritedParameterExpression(parent, PARAM_A, 42)).toBeUndefined();
    expect(inheritedParameterExpression(parent, PARAM_A, '')).toBeUndefined();
    expect(inheritedParameterExpression(parent, PARAM_A, ['some-other-value'])).toBeUndefined();
    expect(inheritedParameterExpression(new Map(), PARAM_A, [SHARED])).toBeUndefined();
  });

  it('CONDITION 1, list-wise: an element the bag does not hold is refused even when the association names it', () => {
    const parent = recordedParent();
    expect(parent.delete(SHARED)).toBe(true);
    expect(inheritedParameterExpression(parent, PARAM_A, [SHARED])).toBeUndefined();
  });

  it('CONDITION 1, list-wise: an EMPTY-STRING element is refused even when the bag holds it', () => {
    const parent: RecordedSecretValues = new Map([
      ['', EXPR_A],
      [SHARED, EXPR_B],
    ]);
    recordResolvedPair(parent, EXPR_A, '');
    recordResolvedPair(parent, EXPR_B, SHARED);
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      { Parameters: { [PARAM_A]: '', [PARAM_B]: SHARED } },
      { Parameters: { [PARAM_A]: EXPR_A, [PARAM_B]: EXPR_B } }
    );
    // The positive sibling proves the recorder ran; an `undefined` assertion here would pass with
    // no recorder call.
    expect(inheritedParameterExpression(parent, PARAM_B, SHARED)).toBe(EXPR_B);
    expect(inheritedParameterExpression(parent, PARAM_A, [''])).toBeUndefined();
  });

  it('REFUSAL 4, list-wise: an expression this pass saw resolve ELSEWHERE is never recorded', () => {
    const parent: RecordedSecretValues = new Map([
      [SHARED, EXPR_B],
      ['a-different-plaintext-2327', EXPR_A],
    ]);
    recordResolvedPair(parent, EXPR_B, SHARED);
    recordResolvedPair(parent, EXPR_A, 'a-different-plaintext-2327');
    recordResolvedPair(parent, EXPR_A, SHARED);
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      PARENT_RESOLVED,
      PARENT_SOURCE
    );
    expect(inheritedParameterExpression(parent, PARAM_B, [SHARED])).toEqual([EXPR_B]);
    expect(inheritedParameterExpression(parent, PARAM_A, [SHARED])).toBeUndefined();
  });

  it('answers PER PLAINTEXT, which is the question the resolver-side bag asks', () => {
    const parent = recordedParent();
    const INNER = 'l1st-pl4intext';
    expect(SHARED).toContain(INNER);
    parent.set(INNER, `{{resolve:secretsmanager:${SECRET_ID}:SecretString:inner::}}`);

    expect(inheritedParameterExpression(parent, PARAM_A, SHARED)).toBe(EXPR_A);
    expect(inheritedParameterExpression(parent, PARAM_A, INNER)).toBeUndefined();
  });
});
