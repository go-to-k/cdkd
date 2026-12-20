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
 * Every `scrubResourceRecord` call in this file models the DEPLOY PERSIST choke
 * point's `observedProperties` walk — the issue-1900 unchanged-resource path,
 * whose bag is a readback `DeployEngine.observedCapture.drainObservedCaptures` just took and
 * installed. That site installs it through `markSameGenerationBag`
 * (`src/deployment/deploy-engine/observed-capture.ts`, the single `observedProperties` writer on
 * the deploy path), the persist choke point states that mark as
 * `claims.observed` (go-to-k/cdkd#5047), and since issue
 * [#2906](https://github.com/go-to-k/cdkd/issues/2906) the derivation's
 * fail-closed arm requires the mark as well as an empty secrets map — so a bare
 * object literal here would model a bag the persist path never produces in this
 * configuration, and would take the NON-failing readback rules.
 *
 * The claim is stated HERE, once, rather than at the twenty call sites: the premise
 * belongs to the whole file, and a per-site spelling is how nineteen sites come
 * to agree and one not to. The UNMARKED direction — a PRIOR generation's bag
 * being re-written unchanged, which must NOT be masked — is #2906's own subject
 * and is covered in `secret-redaction-uncertified-fail-closed.test.ts`.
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

/** ECS-shaped: `ContainerDefinitions[].Environment[]`, keyed by `Name` twice. */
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

/**
 * What `DescribeTaskDefinition` echoes back: the RESOLVED value, and both list
 * levels in a different order from the template. The reorder is the whole
 * reason `descendArrays: false` exists on a readback bag, so the fixture has to
 * carry it or the case proves nothing.
 */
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

/**
 * Issue #1915 — a secret nested in an ARRAY on the UNCHANGED-resource path.
 *
 * Both halves that would otherwise catch it are off there BY DESIGN: positional
 * array descent is unsound on an AWS readback (list order is not preserved),
 * and the value scan has no needles because the resource was never resolved
 * this deploy so its `perResourceSecrets` entry is empty (#1900). Keying the
 * descent on an element IDENTITY field restores POSITION without depending on
 * order, which answers the `descendArrays: false` rationale on its own terms.
 */
describe('secret-redaction - keyed array descent (issue #1915)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  it('redacts an array-nested secret on the unchanged path with an EMPTY secrets map', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: taskDefinitionProperties(),
        observedProperties: taskDefinitionObserved(),
      },
      // UNCHANGED resource: never resolved this deploy, so no needles exist.
      new Map()
    );

    expect(envValue(scrubbed.observedProperties, 'app', 'DB_PASSWORD')).toBe(EXPR);
    expect(JSON.stringify(scrubbed)).not.toContain(PLAINTEXT);
    // Non-secret siblings are untouched, at both list levels.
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
        // API Gateway answers the responses in its own order.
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
    // The shared walk never pairs by `StatusCode` (the revert pairs a Method's
    // response lists by it, scoped to that type): the plaintext never survives.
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

  // The fence that keeps the relaxation from becoming blind positional descent
  // in disguise. A plain-string array carries no identity field, so no pairing
  // is possible — and the required outcome is that NOTHING is written, not that
  // something plausible is guessed. Writing EXPR onto element 1 here would be
  // the exact failure `descendArrays: false` was protecting against.
  it('refuses to pair a keyless array rather than mis-assigning by position', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Command: [EXPR, 'serve'] },
        observedProperties: { Command: ['serve', PLAINTEXT] },
      },
      new Map()
    );

    // Element 1 is MASKED rather than kept, since issue #2852: no pairing means
    // no way to tell a resolved secret from an ordinary literal, and keeping it
    // persisted the plaintext. `serve` survives because the SOURCE spells it,
    // which is the whole of the narrowing that stops the refusal from emptying
    // an ordinary baseline.
    expect(scrubbed.observedProperties!['Command']).toEqual(['serve', SECRET_MASK]);
    // The #1915 fence itself, restated positively: refusing must not write the
    // source EXPRESSION onto a position it could not pair.
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(PLAINTEXT);
  });

  // Uniqueness is what makes a pairing impossible to get wrong, so a repeated
  // identity value must refuse the whole array rather than pair on first match.
  //
  // The source's LAST duplicate is the one carrying the expression, and both
  // bag elements would meet it if the index were built without the uniqueness
  // check — so dropping that check writes EXPR onto BOTH leaves, including the
  // one that holds ordinary config. A fixture whose duplicates carry the same
  // values would pass either way and pin nothing.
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

    // Neither leaf takes EXPR — the rule this case exists for. The plaintext
    // leaf is now MASKED (issue #2852) while `plain` survives on both sides,
    // because the SOURCE spells it: the refusal keeps what the template can
    // account for and drops only what it cannot.
    expect(scrubbed.observedProperties!['Environment']).toEqual([
      { Name: 'DUP', Value: SECRET_MASK },
      { Name: 'DUP', Value: 'plain' },
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  // An element the source does not have is not guessed at either.
  // An element the source does not carry is not guessed at. Two things make
  // this discriminating rather than merely true:
  //
  //  - The secrets map is EMPTY, so the value scan cannot stand in for the
  //    keyed pairing. With a populated map both mechanisms produce the same
  //    answer and the case passes with the entire keyed arm dead — which is
  //    what an earlier version of it did.
  //  - The unpaired element's value is an unrelated LITERAL, so a fabricated
  //    pairing is visible: it would take the source's expression, and the
  //    assertion names that specific wrong answer rather than only the right
  //    one.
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
      // TEMPLATE source, so the walk takes the non-trusting rules too.
      { Environment: [{ Name: 'KNOWN', Value: EXPR }] }
    );

    const env = scrubbed.observedProperties!['Environment'] as Array<Record<string, unknown>>;
    expect(env[0]!['Value']).toBe(EXPR);
    expect(env[1]!['Value']).toBe('an-unrelated-literal');
    expect(env[1]!['Value']).not.toBe(EXPR);
  });

  // #1901 fence for the new descent: a TEMPLATE source carries PUBLIC ssm
  // expressions, and keying must not smuggle one into state — a public
  // parameter stored as its expression is a perpetual UPDATE.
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

  // MULTI-KEY fallback. The duplicate-`Name` case above cannot see this: its
  // elements have no `Key` at all, so "refused the array" and "tried `Key` and
  // found nothing" produce the same output. Here `Name` is degenerate (repeated
  // on both sides) while `Key` is a clean identity, so the two answers diverge:
  // refusing the array leaves the plaintext, trying the next key redacts it.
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

  // The EMPTY identity string is refused, for the reason the value scan refuses
  // an empty needle: it is not a distinguishing value, so pairing on it is
  // pairing on nothing.
  //
  // SINGLE-element arrays on purpose. A two-element fixture cannot isolate this
  // rule — two elements both carrying `Name: ''` already fail the UNIQUENESS
  // check, so the array is refused either way and dropping the empty-string
  // guard changes no output. With one element per side, uniqueness holds
  // trivially and only the empty-string rule stands between two UNRELATED
  // entries and a pairing that would copy a secret reference onto a literal.
  it('refuses an EMPTY identity value rather than pairing on it', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Entries: [{ Name: '', Value: EXPR }] },
        observedProperties: { Entries: [{ Name: '', Value: 'an-unrelated-literal' }] },
      },
      new Map()
    );

    // EXPR must not appear. Pairing these would rewrite the leaf to EXPR — a
    // property silently replaced by a secret reference it has nothing to do
    // with, which on the next deploy is applied to AWS.
    //
    // The leaf itself is MASKED since issue #2852 rather than kept: with the
    // pairing refused, `an-unrelated-literal` and a resolved secret are
    // indistinguishable to this walk, and keeping it is what persisted the
    // plaintext on every shape where it WAS the secret. `Name: ''` survives —
    // the source spells it — so the refusal is not a blanket erase.
    expect(scrubbed.observedProperties!['Entries']).toEqual([
      { Name: '', Value: SECRET_MASK },
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  // Degenerate identity SHAPES, all of which must refuse rather than pair. Each
  // row is a different way `item[key]` fails to be a usable identity.
  //
  // The identity value is the SAME on both sides on purpose. An earlier draft
  // used different ones (`1` against `2`), which meant no pairing was possible
  // whatever the type check did — so dropping `typeof id !== 'string'` changed
  // no output and the row fenced nothing. With equal ids, only the type check
  // stands between these two elements and a pairing that copies the source's
  // secret reference onto an unrelated literal.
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
    // Masked rather than kept since issue #2852; `Name` survives because the
    // source carries the same value. What must NOT appear is EXPR.
    expect(scrubbed.observedProperties!['Entries']).toEqual([
      { Name: id, Value: SECRET_MASK },
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  // A MISSING identity field on one side only. The two elements are otherwise
  // the SAME element, so the missing field is the only thing that can refuse
  // the pairing — with a differing identity instead, no pairing would have been
  // possible anyway and the case would fence nothing.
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

  // SOURCE-side uniqueness, which nothing else here reaches: the duplicate case
  // above has duplicates on BOTH sides, so the BAG arm refuses first and
  // dropping `isUniquelyKeyedBy(source, key)` changes no output. With a unique
  // bag and a duplicated SOURCE, only the source-side check stands between the
  // bag element and the LAST duplicate — the collapse the whole uniqueness rule
  // exists to forbid, and the one that silently picks a sibling's expression.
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
    // NOT REDACTED TO AN EXPRESSION is the correct answer here: the source
    // cannot say which of its two `db` entries this is, and guessing the last
    // one is the defect. Since issue #2852 "cannot say" is spelled as a MASK
    // rather than as the plaintext — the guess is still refused, and neither
    // EXPR nor OTHER_EXPR may appear.
    expect(scrubbed.observedProperties!['Entries']).toEqual([
      { Name: 'db', Value: SECRET_MASK },
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(OTHER_EXPR);
  });

  // The flip side of running keyed BEFORE positional: two well-keyed lists can
  // still be keyed on DISJOINT identities (a provider normalising `Name` in its
  // `effectiveProperties`). Nothing pairs, and taking the keyed result anyway
  // would pre-empt an exact positional descent — collapsing a colliding pair
  // onto whichever expression the value map kept.
  it('falls back to positional when a keyed pairing matches NOTHING', () => {
    const EXPR_A = '{{resolve:secretsmanager:app/a:SecretString:pw}}';
    const EXPR_B = '{{resolve:secretsmanager:app/b:SecretString:pw}}';
    const SHARED = 'one-value-two-references';
    // Collapsed by construction: the map is keyed by the resolved plaintext.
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

  // An INHERITED identity field is not an identity. This is the only shape that
  // makes the `Object.hasOwn` guard observable — a missing key and an inherited
  // one both read as `undefined` without it, so the case above cannot tell them
  // apart. State that came from `JSON.parse` never carries a prototype, so this
  // is about the two walks in this module AGREEING: the object walk already
  // uses `Object.hasOwn`, and a pairing rule that quietly accepted the
  // prototype chain would diverge from it the moment a caller hands in a
  // constructed bag.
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

  // A SOURCE longer than the bag: the extra source elements simply have no
  // partner and contribute nothing. The point is that they do not shift the
  // pairing of the ones that DO match.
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

  // The `bag.length === source.length` conjunct of `positionalIsExact`, ALONE.
  //
  // The case above reads like it covers this and does not: its one pairing sits
  // at source index 1 while the bag element sits at 0, so `orderPreserved` is
  // already false and the length conjunct is never consulted. Deleting the
  // conjunct left that test — and the whole suite — green.
  //
  // Here the pairing IS at its own index, so `descendArrays` and
  // `orderPreserved` both hold and the differing lengths are the only thing
  // left standing between the unpaired element and a fabricated partner.
  // Without the conjunct, `x` is handed `source[0]` — an element it has no
  // relationship to — and takes its expression, on the replay path that pushes
  // to AWS.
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
    // `b` pairs by identity at its own index, which is what makes
    // `orderPreserved` true and isolates the conjunct.
    expect(env[1]!['Value']).toBe(EXPR_B);
    // `x` has no partner and the lengths differ, so it must keep its own value.
    // Without the conjunct it becomes EXPR_A.
    expect(env[0]!['Value']).toBe('an-unrelated-literal');
    expect(env[0]!['Value']).not.toBe(EXPR_A);
  });

  // BOUND, not a fix (documented on `identityKeyFor`): when the identity field
  // ITSELF holds the secret, the two sides are KNOWN to differ, so no pairing is
  // possible and the element's other leaves are not reached either. Pinned so
  // the REFUSAL is the pinned behavior — the failure mode must stay "the leaf
  // keeps its plaintext", never "the leaf is paired with a guess".
  it('refuses to pair when the IDENTITY FIELD itself holds the secret', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Entries: [{ Name: EXPR, Value: 'plain' }] },
        observedProperties: { Entries: [{ Name: PLAINTEXT, Value: 'plain' }] },
      },
      new Map()
    );
    // The IDENTITY leaf is now MASKED (issue #2852) — this is the shape the
    // old "keeps its plaintext" residual was worst at, since the plaintext IS
    // the secret by construction here. `Value: 'plain'` survives, the source
    // spelling it. What must still NOT happen is EXPR appearing on this element
    // from a fabricated pairing.
    expect(scrubbed.observedProperties!['Entries']).toEqual([
      { Name: SECRET_MASK, Value: 'plain' },
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  // FLIPPED DELIBERATELY for issue #2012, and the bound it used to pin is kept
  // by the case below rather than dropped.
  //
  // `identityKeyFor` still refuses this shape — the OUTER elements are arrays,
  // so there is no identity field to key on — and that half of the bound is
  // unchanged. What changed is that refusing a keyed pairing is no longer the
  // end of the readback walk: the anchor pass descends the outer list
  // positionally once the inner elements' own anchors vouch for the alignment
  // (`Name: 'db'` here), which answers the order objection instead of ignoring
  // it. The old assertion pinned a LEAK, so closing it is the point of the
  // lane; what must stay pinned is that the closure rests on corroboration.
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

  // ...and the BOUND the case above used to carry, restated on a fixture that
  // can still express it. Positional descent into an outer list is exactly what
  // `descendArrays: false` refuses, so the relaxation must die the moment the
  // order assumption is demonstrably false: AWS returned the two inner lists
  // the other way round, index 0's anchors disagree, and the whole array is
  // refused. Since issue #2852 the refusal MASKS what the source cannot account
  // for instead of persisting it, so the plaintext no longer survives — the
  // assertion below is what says so.
  //
  // The inner elements are KEYLESS on purpose, and an earlier version of this
  // case was INERT because they were not. With `{Name:'db', ...}` inside, the
  // plaintext survived because the inner KEYED descent found no `Name` partner
  // across the reorder — nothing to do with outer anchors — so the case stayed
  // green under gate-deletion, anchor-deletion AND the pre-change source, i.e.
  // it pinned the bound it exists for under no mutation at all. With plain
  // strings inside, only the anchor pass can refuse this, and deleting the gate
  // reds it.
  it('does NOT reach an array of ARRAYS whose outer list was REORDERED', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Matrix: [['--pw', EXPR], ['--verbose', 'plain']] },
        observedProperties: { Matrix: [['--verbose', 'plain'], ['--pw', PLAINTEXT]] },
      },
      new Map()
    );
    // The outer refusal stands; what it PERSISTS changed with issue #2852. Every
    // literal here (`--verbose`, `plain`, `--pw`) is spelled by the source and
    // survives, so the whole cost of the refusal is the one leaf the source
    // cannot account for — the plaintext.
    expect(scrubbed.observedProperties!['Matrix']).toEqual([
      ['--verbose', 'plain'],
      ['--pw', SECRET_MASK],
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  // ORDERING: keyed descent must run BEFORE positional, not merely where
  // positional is refused. This array satisfies BOTH — equal lengths under a
  // `descendArrays: true` caller AND a clean `Name` identity — so it is the
  // only shape where the order of the two branches is observable. The provider
  // returned its `effectiveProperties` list in the other order, which
  // `descendArrays` assumes never happens and cannot enforce; keying is right
  // regardless, indexing puts each leaf on its SIBLING's expression.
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
    // Indexing would give B the value of EXPR_A here — nothing leaks either way,
    // which is exactly why only an expression-level assertion catches it.
    expect(env[0]!['Value']).toBe(EXPR_B);
    expect(env[1]!['Value']).toBe(EXPR_A);
  });

  // The other half of "keyed before positional": keying must never PRE-EMPT a
  // positional descent that would have been exact. With one element renamed,
  // keying pairs the survivor and the renamed one has no partner — and dropping
  // it to the value scan hands it a COLLIDING SIBLING's expression, which the
  // replay then applies to AWS (the #1910 class). Positional is exact here
  // (`descendArrays`, equal lengths, and every pairing at its own index), so the
  // unpaired element takes its positional partner instead.
  it('gives an unpaired element its POSITIONAL partner when positional would be exact', () => {
    const EXPR_A = '{{resolve:secretsmanager:app/a:SecretString:pw}}';
    const EXPR_B = '{{resolve:secretsmanager:app/b:SecretString:pw}}';
    const SHARED = 'one-value-two-references';
    // Collapsed by construction — the map is keyed by the resolved plaintext,
    // so the value scan can only ever answer EXPR_B for both leaves.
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

  // ...and the fence that keeps that from becoming blind positional descent: if
  // the pairings that DID happen are out of order, the order assumption behind
  // positional descent is demonstrably false HERE, so an unpaired element must
  // NOT be handed `source[i]`. It falls to the value scan instead.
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
    // B paired by key, so it is exact. The renamed one took the value scan —
    // which is right here BECAUSE the map is not collapsed; had it been, the
    // honest answer is still "do not guess from a demonstrably wrong order".
    expect(env[0]!['Value']).toBe(EXPR_B);
    expect(env[1]!['Value']).toBe(EXPR_A);
  });

  // The #1900 half of the same bar, restated as its own case so a future edit
  // that "tidies" the gate to `paired === bag.length` fails here rather than in
  // review: with an EMPTY secrets map the value scan has no needles, so
  // demanding that every element pair would un-redact the one that did.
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

  // The trust flag has to survive the ARRAY boundary. Nothing else carries it
  // across one: every other keyed case uses a `secretsmanager` expression, which
  // `isKnownSecretExpression` accepts by SPELLING, so it would pass with the
  // recursion silently dropping `trustAnyExpression`. An UNRECORDED ssm
  // reference is the discriminator — only the blanket trust can persist it.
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

  // Pins the identity-key LIST. Its doc says widening "has to be justified per
  // shape", which is unenforced unless something fails when the list grows.
  // `Value` is the tempting wrong addition — it is a field name that looks like
  // an identity and is exactly where secrets live, so admitting it would pair
  // elements BY THEIR SECRET and copy a reference onto an unrelated element.
  //
  // REORDERED and TWO elements, both load-bearing (issue #2012). The earlier
  // fixture was a single element carrying `Value: 'shared-id'` on both sides,
  // and the anchor pass added for #2012 pairs exactly that shape — one matching
  // non-reference position IS the corroboration it asks for — so the case
  // stopped discriminating: it produced `Data: <expr>` whether or not `Value`
  // sat in the list, and the assertion could only be flipped, not kept. Order
  // is what separates the two mechanisms. Anchor pairing refuses this array
  // outright (`Value` differs at index 0, so the positions do not corroborate),
  // while a widened ARRAY_IDENTITY_KEYS pairs bag[1] to source[0] ACROSS the
  // reorder and copies EXPR onto a literal — the harm this case exists to name.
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
            { Value: 'id-2', Data: 'plain' },
            { Value: 'id-1', Data: 'an-unrelated-literal' },
          ],
        },
      },
      new Map()
    );

    // `Value` is not in `ARRAY_IDENTITY_KEYS`, so no keying happens and the
    // anchor pass refuses the reordered list. Both `id-*` and `plain` survive
    // (the source spells them); `an-unrelated-literal` does not and is masked
    // (issue #2852). EXPR must not appear.
    expect(scrubbed.observedProperties!['Entries']).toEqual([
      { Value: 'id-2', Data: 'plain' },
      { Value: 'id-1', Data: SECRET_MASK },
    ]);
    expect(JSON.stringify(scrubbed.observedProperties)).not.toContain(EXPR);
  });

  // The INTERSECTION of this PR's two issues, which only the integ covered: a
  // secret whose resolved plaintext is itself a `{{resolve:...}}` string
  // (#1917), nested two arrays deep and reachable only by keyed descent
  // (#1915), on the unchanged path where the secrets map is empty.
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

  // INVARIANT 1 of the positional fallback: no two bag elements may share a
  // source partner. The paired element claims `source[0]`; the unpaired one
  // must take `source[1]`, its own index, NOT the element already claimed.
  //
  // The unpaired element's plaintext is deliberately absent from the map, so
  // only positioning can supply an expression for it — if the fallback handed
  // it `source[0]` instead, it would carry `a`'s expression and the two leaves
  // would both name the same secret.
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
    // The failure this exists for: both leaves naming the same secret.
    expect(env[1]!['Value']).not.toBe(env[0]!['Value']);
  });

  // INVARIANT 2: with ZERO pairings the fallback must still reach positional,
  // which is what makes the removed `paired > 0` gate unreachable rather than
  // merely unused. `orderPreserved` is vacuously true when nothing pairs, so
  // `positionalIsExact` reduces to the positional arm's own condition.
  //
  // Distinct from the disjoint-identity case elsewhere in this file: there the
  // expressions differ so a value scan would give a visibly wrong answer; here
  // the map is EMPTY, so a value scan gives NO answer and only positional can
  // redact either leaf.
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

  // The keyed arm is also the new answer for a `descendArrays: true` caller
  // whose array LENGTH diverged — the rollback replay shape. Positional descent
  // is still refused there (a producer that drops an element must not be walked
  // by index), but equality-based pairing cannot mis-align.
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

/**
 * The readback REFUSAL added for issue #1926, and the two guards its review
 * measured into it. Lives beside the #1915 fences on purpose: those fences are
 * what rejected the first attempt at this pass, and both sets constrain the
 * same walk from opposite directions — #1915 says do not GUESS a position,
 * #1926 says do not PERSIST a plaintext, and the only way to satisfy both is to
 * substitute exactly where the source can account for the leaf.
 */
describe('secret-redaction - readback refusal (issue #1926)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  const PUBLIC_SSM = '{{resolve:ssm:/app/public-host}}';
  const SECURE_SSM = '{{resolve:ssm:/app/secure-token}}';

  // `STATE_SOURCED_BASELINE_RULES`: these cases are about what a drift BASELINE
  // persists, which is the destination the fail-closed refusal of issue #2852
  // is declared for. The sibling constant `STATE_SOURCED_READBACK_RULES` keeps
  // the pre-#2852 answer and is exercised in
  // `secret-redaction-uncertified-fail-closed.test.ts`.
  const refuse = (bag: unknown, source: unknown): unknown =>
    redactSecretsForState(bag, new Map<string, string>(), source, STATE_SOURCED_BASELINE_RULES);

  it('substitutes a MIXED leaf the whole-token arm cannot reach', () => {
    // The dominant CDK shape: an `Fn::Join` around a secret renders a leaf that
    // CONTAINS the reference instead of BEING it, so `redactByPath`'s
    // whole-token test never fires and — with an empty map — the value scan has
    // no needle either.
    const out = refuse(
      { Url: `postgres://u:${PLAINTEXT}@host` },
      { Url: `postgres://u:${EXPR}@host` }
    );
    expect((out as Record<string, unknown>)['Url']).toBe(`postgres://u:${EXPR}@host`);
  });

  it('does NOT write a scalar over a CONTAINER the readback reported', () => {
    // The type guard. Without it a reference-shaped SOURCE returned its string
    // whatever the bag was, so `{Foo: {a: 1}}` became `{Foo: '{{resolve:...}}'}`
    // — fabricating a baseline AWS never reported, which `--revert` then writes
    // back. Reachable when a provider structures a leaf the template spells as
    // a reference.
    //
    // `Foo` stays a CONTAINER — the property this case exists for. Its string
    // leaf is masked since issue #2852 (`plain` is not spelled by the source
    // here, which is `{Foo: EXPR}`), and `a: 1` is untouched because a number
    // cannot be a resolved secret. This is #2852's "a source leaf promoted to a
    // container" row, which used to persist whatever the provider returned.
    expect(refuse({ Foo: { a: 1, b: 'plain' } }, { Foo: EXPR })).toEqual({
      Foo: { a: 1, b: SECRET_MASK },
    });
    expect(refuse({ Foo: [1, 2] }, { Foo: EXPR })).toEqual({ Foo: [1, 2] });
    expect(refuse({ Foo: 42 }, { Foo: EXPR })).toEqual({ Foo: 42 });
  });

  it('EMPTY MAP: a mixed `{{resolve:ssm:` leaf is REFUSED, not read as public', () => {
    // The regression the `secrets-dynamic-ref` integ caught and every unit
    // assertion missed, which is why this test exists at all.
    //
    // `isRecordedSecretExpression` only ever says "yes" about a token some pass
    // RESOLVED. `cdkd state refresh-observed` resolves nothing — its empty map
    // is issue #1926's own design decision — so reading absence as "public"
    // made EVERY ssm mixed leaf look public and persisted the DECRYPTED
    // SecureString. The shape below is the fixture's `DB_URL` verbatim.
    //
    // Fail closed here is also the SAME premise the whole-token arm acts on: a
    // public `String` parameter is stored RESOLVED (issue #1901), so a token
    // that survives in a persisted state bag is a SecureString by construction.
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
    // The call the deploy persist choke point actually makes for an UNCHANGED
    // resource. Pinned separately from the direct call above because the rules
    // are DERIVED here rather than passed, and it is that derivation the integ
    // exercised.
    //
    // NOT `cdkd state refresh-observed`, which this comment used to claim: that
    // command passes `STATE_SOURCED_BASELINE_RULES` explicitly and never
    // consults the derivation (the sibling correction in
    // `secret-redaction-uncertified-fail-closed.test.ts` made the same fix).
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
    // The object arm and the keyed-array arm each recurse with `secrets`, and
    // only the object one was covered. That asymmetry is how the empty-map
    // regression shipped one level up: a predicate reading a store some paths
    // never populate, with no test on the path that does not.
    //
    // The integ cannot backstop this shape either — its fixture puts DB_URL in
    // a Lambda `Environment.Variables` OBJECT, so the array arm is unexercised
    // end to end. Verified against the shipped code before writing: the
    // expression survives, so this pins working behaviour rather than
    // describing a leak.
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
    // The other side of the split. With a map, some pass DID resolve this bag,
    // so absence from the verdict store is real evidence the parameter is
    // public — a `String` parameter is legitimately stored RESOLVED, and
    // substituting the expression over it is phantom drift on ordinary config.
    //
    // The map is deliberately non-empty and deliberately about a DIFFERENT
    // secret: it is the presence of a resolution pass that licenses the
    // inference, not anything about this leaf.
    const out = redactSecretsForState(
      { Url: 'pre-public-host-post' },
      new Map<string, string>([['unrelated-secret', EXPR]]),
      { Url: `pre-${PUBLIC_SSM}-post` },
      STATE_SOURCED_READBACK_RULES
    ) as Record<string, unknown>;
    expect(out['Url']).toBe('pre-public-host-post');
  });

  it('still refuses a mixed leaf whose ssm reference was RECORDED as secret', () => {
    // The other polarity of the same rule: a `SecureString` is spelled exactly
    // like the public one, so the verdict comes from what the resolver
    // recorded. Losing this arm turns the #1901 fix into a blanket exemption.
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
    // `{{resolve:ssm-secure:` does not start with `{{resolve:ssm:` — the next
    // character is `-`. Pinned because a prefix test written one character
    // looser would silently exempt every ssm-secure reference.
    const secure = '{{resolve:ssm-secure:/app/token}}';
    expect(refuse({ Url: 'pre-x-post' }, { Url: `pre-${secure}-post` })).toEqual({
      Url: `pre-${secure}-post`,
    });
  });

  it('applies on the DEPLOY path: scrubResourceRecord with an empty map and no template bag', () => {
    // The coupling issue #1926 was hoisted for, and the reason it is a UNIT
    // test: `DeployEngine.redactStateForPersist` calls exactly this for an
    // UNCHANGED resource — no secrets (never resolved this deploy) and no
    // template bag — so the observed walk derives
    // `STATE_SOURCED_READBACK_RULES` and inherits the refusal with no
    // deploy-engine change. Flipping that derivation drops the default-deploy
    // redaction, and without this test only the real-AWS integ would notice.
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
    // Row 4 of the module's per-shape table, and the flip is on purpose — the
    // previous revision of this case asserted `PLAINTEXT` and said so.
    //
    // There is still no source leaf to position against, and the key is still
    // NOT refused: an extra key is the NORM in an AWS readback (`FunctionName`,
    // `MemorySize`, `LastModified`), so refusing them would empty the drift
    // baseline of every secret-bearing resource. What changed is that the value
    // scan this position already fell back to now HAS a needle — learned from
    // `Password`, the sibling the source does carry.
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
    // The discriminating half of the case above. A derived needle rewrites a
    // positionless leaf only when its VALUE is the learned plaintext; an
    // ordinary AWS-reported field keeps what AWS reported, so the drift
    // baseline is not emptied and `--revert` still pushes the real value.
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
    // The third accumulator. Its two siblings (the path walk and the refusal
    // walk) are fenced; this one — reached with NO source, so the value scan
    // rather than the path pass — was not, and `out[k] = ...` on a normal
    // object would drop the key onto the prototype instead of into the bag.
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
    // The gate's third conjunct, from the other side. Scrub has already
    // repositioned `properties` onto TODAY's template, so its source is a
    // different generation and substituting from it would rewrite a baseline
    // onto a reference the stack may never have deployed (issue #1917).
    const out = redactSecretsForState(
      { Url: `postgres://u:${PLAINTEXT}@host` },
      new Map<string, string>(),
      { Url: `postgres://u:${EXPR}@host` },
      STATE_SOURCED_CROSS_GENERATION_RULES
    );
    expect((out as Record<string, unknown>)['Url']).toBe(`postgres://u:${PLAINTEXT}@host`);
  });
});
