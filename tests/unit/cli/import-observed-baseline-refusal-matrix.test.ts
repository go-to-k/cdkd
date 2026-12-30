import { describe, it, expect, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const SECRET_ID = 'cdkd-2828-matrix';
const PLAINTEXT = 'matrix-decrypted-value';
/**
 * Must differ from PLAINTEXT, or the derived-needle pass rewrites the dropped leaf and the
 * two-reference row never leaks.
 */
const SECRET_ID_2 = 'cdkd-2828-matrix-two';
const PLAINTEXT_2 = 'matrix-second-decrypted-value';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    async send(command: {
      input?: { SecretId?: string };
      constructor: { name: string };
    }): Promise<unknown> {
      if (command.input?.SecretId === SECRET_ID_2) {
        return { SecretString: JSON.stringify({ pw: PLAINTEXT_2 }) };
      }
      if (command.input?.SecretId !== SECRET_ID) {
        const notFound = new Error("Secrets Manager can't find the specified secret.");
        notFound.name = 'ResourceNotFoundException';
        throw notFound;
      }
      return { SecretString: JSON.stringify({ pw: PLAINTEXT }) };
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});

const {
  resolveImportedProperties,
  captureObservedForImportedResources,
  rebuiltLogicalIdsFrom,
  ObservedBaselineRefusals,
} =
  await import(
  '../../../src/cli/commands/import.js'
);
const { SECRET_MASK } = await import('../../../src/deployment/secret-redaction.js');
const { getLogger } = await import('../../../src/utils/logger.js');

const TOKEN = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:pw::}}`;
const TOKEN_2 = `{{resolve:secretsmanager:${SECRET_ID_2}:SecretString:pw::}}`;
const MISSING_TOKEN = '{{resolve:secretsmanager:cdkd-2828-absent:SecretString:pw::}}';

interface Row {
  readonly name: string;
  readonly properties: Record<string, unknown>;
  readonly readback: Record<string, unknown>;
  readonly refused: boolean;
  readonly why: string;
  readonly template?: Partial<CloudFormationTemplate>;
  /**
   * Exact bag for a non-refused row: `not.toContain` alone also passes on a redactor that returns
   * `{}`.
   */
  readonly expected?: Record<string, unknown>;
  /** Refused though it would not leak; exempt from the premise loop. */
  readonly overRefusal?: boolean;
  /**
   * Refused, but a replay writes SECRET_MASK rather than plaintext, so the premise loop expects
   * the mask.
   */
  readonly closedByMask?: boolean;
  /**
   * Refused, and a replay writes the record's wrong literal over the secret, as a plain member
   * beside a secret keeps the recorded value (#9581): the baseline would claim a value AWS lacks.
   */
  readonly wrongLiteral?: string;
  readonly expectedOnReplay?: Record<string, unknown>;
  readonly needle?: string;
}

const ROWS: readonly Row[] = [
  {
    name: 'whole-token leaf, resolves',
    properties: { Detail: { pw: TOKEN } },
    readback: { Detail: { pw: PLAINTEXT } },
    expected: { Detail: { pw: TOKEN } },
    refused: false,
    why: 'the persisted bag holds the token as a string leaf — the walk substitutes it',
  },
  {
    name: 'MIXED leaf embedding the token, resolves',
    properties: { Detail: { url: `postgres://u:${TOKEN}@h/db` } },
    readback: { Detail: { url: `postgres://u:${PLAINTEXT}@h/db` } },
    expected: { Detail: { url: `postgres://u:${TOKEN}@h/db` } },
    refused: false,
    why: "the mixed-leaf refusal inside redactSecretsForState covers it",
  },
  {
    name: 'Fn::Join-assembled token, resolves',
    properties: {
      Detail: {
        pw: {
          'Fn::Join': ['', [`{{resolve:secretsmanager:${SECRET_ID}`, ':SecretString:pw::}}']],
        },
      },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    expected: { Detail: { pw: TOKEN } },
    refused: false,
    why: 'the resolve collapses the join to one string leaf carrying the token',
  },
  {
    name: 'no dynamic reference at all, resolves',
    properties: { Detail: { name: 'plain-literal' } },
    readback: { Detail: { name: 'plain-literal', AwsOnly: 'added' } },
    expected: { Detail: { name: 'plain-literal', AwsOnly: 'added' } },
    refused: false,
    why: 'nothing to disclose — refusing would cost a baseline for no gain',
  },
  {
    name: 'Fn::Join-assembled token, resolve THROWS',
    properties: {
      Detail: {
        pw: { 'Fn::Join': ['', ['{{resolve:secretsmanager:', { Ref: 'NoSuchResource' }, '}}']] },
      },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    closedByMask: true,
    expectedOnReplay: { Detail: { pw: SECRET_MASK } },
    why:
      'raw OBJECT leaf vs STRING readback — the walk cannot pair them (round 1). ' +
      'Since #2885 that same un-pairability makes the capture write a MASK, so ' +
      'the refusal is now the outer of two layers rather than the only one',
  },
  {
    name: 'whole-token STRING leaf, resolve THROWS on a SIBLING property',
    properties: { Detail: { pw: TOKEN }, Other: { Ref: 'NoSuchResource' } },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    overRefusal: true,
    why:
      'the walk COULD pair this one, but the throw-arm test is coarse on purpose ' +
      '— see the three rows below for what precision here cost',
  },
  {
    name: 'complete token wrapped in a single-element Fn::Join, resolve THROWS',
    properties: {
      Detail: { pw: { 'Fn::Join': ['', [TOKEN]] } },
      Other: { Ref: 'NoSuchResource' },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    closedByMask: true,
    expectedOnReplay: { Detail: { pw: SECRET_MASK } },
    why:
      'THE REGRESSION ROW. A precise throw-arm test counted this token as complete ' +
      'on both sides and admitted it; the walk sees an OBJECT where the readback ' +
      'has a STRING and cannot pair them. It USED TO return the plaintext ' +
      'untouched, which is what made admitting it a leak; since #2885 the ' +
      'un-paired position is masked, so the regression this row records is now ' +
      'a masked baseline rather than a disclosure',
  },
  {
    name: 'complete token wrapped in Fn::Sub, resolve THROWS',
    properties: {
      Detail: { pw: { 'Fn::Sub': TOKEN } },
      Other: { Ref: 'NoSuchResource' },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    closedByMask: true,
    expectedOnReplay: { Detail: { pw: SECRET_MASK } },
    why: 'second spelling of the row above — the wrapper is what matters, not Fn::Join',
  },
  {
    name: 'complete token wrapped in Fn::If, resolve THROWS',
    properties: {
      Detail: { pw: { 'Fn::If': ['IsProd', TOKEN, 'other'] } },
      Other: { Ref: 'NoSuchResource' },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    closedByMask: true,
    expectedOnReplay: { Detail: { pw: SECRET_MASK } },
    why: 'third spelling — an unresolved Fn::If is an object leaf like any other',
    template: {
      Parameters: { Stage: { Type: 'String' } },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'no dynamic reference, resolve THROWS',
    properties: { Detail: { name: 'plain-literal' }, Other: { Ref: 'NoSuchResource' } },
    readback: { Detail: { name: 'plain-literal' } },
    refused: true,
    overRefusal: true,
    why:
      'nothing to disclose, refused anyway — the price of refusing on the THROW ' +
      'itself rather than on any predicate over a bag the resolver could not finish',
  },
  {
    name: 'Fn::If under a DOWNGRADED condition, secret in the UNTAKEN branch',
    properties: { Detail: { 'Fn::If': ['IsProd', { pw: TOKEN }, { pw: 'dev-placeholder' }] } },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why: 'resolves cleanly to the false branch, so the marker is LOST (round 2)',
    template: {
      Parameters: { Stage: { Type: 'String' } },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'Fn::If under a DOWNGRADED condition, secret in the TAKEN branch',
    properties: { Detail: { 'Fn::If': ['IsProd', { pw: 'prod-placeholder' }, { pw: TOKEN }] } },
    readback: { Detail: { pw: PLAINTEXT } },
    expected: { Detail: { pw: TOKEN } },
    refused: false,
    why: 'the selected branch keeps the marker — the mirror of the row above',
    template: {
      Parameters: { Stage: { Type: 'String' } },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'TWO references to DIFFERENT secrets, one resolved and one dropped by a downgraded Fn::If',
    properties: {
      Detail: { kept: TOKEN, dropped: { 'Fn::If': ['IsProd', TOKEN_2, 'dev-placeholder'] } },
    },
    readback: { Detail: { kept: PLAINTEXT, dropped: PLAINTEXT_2 } },
    refused: true,
    needle: PLAINTEXT_2,
    wrongLiteral: 'dev-placeholder',
    why:
      'a surviving sibling reference must not vouch for the dropped one — and ' +
      'the secrets differ, so the derived-needle pass cannot rescue it either',
    template: {
      Parameters: { Stage: { Type: 'String' } },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'reference from a PARAMETER DEFAULT, resolve THROWS on a sibling',
    properties: { Detail: { pw: { Ref: 'SecretRef' } }, Other: { Ref: 'NoSuchResource' } },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      'ROUND-4 CLASS. The reference is sourced OUTSIDE the property bag, so an ' +
      'opener count over the raw bag reads ZERO — a predicate gated on that ' +
      'count admitted this and leaked',
    template: { Parameters: { SecretRef: { Type: 'String', Default: TOKEN } } },
  },
  {
    name: 'reference from a MAPPINGS entry, resolve THROWS on a sibling',
    properties: {
      Detail: { pw: { 'Fn::FindInMap': ['M', 's', 'pw'] } },
      Other: { Ref: 'NoSuchResource' },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why: 'second source outside the bag — same zero opener count, same leak',
    template: { Mappings: { M: { s: { pw: TOKEN } } } },
  },
  {
    name: 'reference from a PARAMETER DEFAULT that RESOLVES cleanly',
    properties: { Detail: { pw: { Ref: 'SecretRef' } } },
    readback: { Detail: { pw: PLAINTEXT } },
    expected: { Detail: { pw: TOKEN } },
    refused: false,
    why:
      'the NEGATIVE control for the two rows above: with no throw AND no ' +
      'condition dropping it, the resolve puts the token into the persisted ' +
      'bag and the walk positions on it. It does NOT establish that the ' +
      'outside-the-bag class is throw-arm-only — an earlier revision of this ' +
      'line claimed that and a reviewer refuted it: drop the same reference ' +
      'with a downgraded Fn::If and BOTH counts read zero. That shape is issue ' +
      '2850, whose rows follow below',
    template: { Parameters: { SecretRef: { Type: 'String', Default: TOKEN } } },
  },
  {
    name: 'BALANCED trade: one reference dropped by a downgraded Fn::If, another ADDED from a parameter Default',
    properties: {
      Prod: { 'Fn::If': ['IsProd', TOKEN, 'dev-placeholder'] },
      Fallback: { Ref: 'SecretRef' },
    },
    readback: { Prod: PLAINTEXT, Fallback: PLAINTEXT_2 },
    refused: true,
    needle: PLAINTEXT,
    why:
      'ISSUE #2850 SHAPE A. The downgrade drops secret A (raw opener 1 -> persisted 0) ' +
      'while the parameter-sourced reference ADDS one (raw 0 -> persisted 1), so the ' +
      'TOTALS balance and a count comparison admits it. The secrets differ, so the ' +
      'derived-needle pass cannot rescue the dropped leaf either',
    template: {
      Parameters: {
        Stage: { Type: 'String' },
        SecretRef: { Type: 'String', Default: TOKEN_2 },
      },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'reference sourced from a PARAMETER DEFAULT, dropped by a downgraded Fn::If — both counts ZERO',
    properties: {
      Detail: { pw: { 'Fn::If': ['IsProd', { Ref: 'SecretRef' }, 'dev-placeholder'] } },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      'ISSUE #2850 SHAPE B. The reference lives ENTIRELY outside the bag (a parameter ' +
      'Default), so the raw count reads zero; the downgrade then drops it, so the ' +
      'persisted count is zero too. 0 < 0 is false, nothing throws, and no warn fires',
    template: {
      Parameters: {
        Stage: { Type: 'String' },
        SecretRef: { Type: 'String', Default: TOKEN },
      },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'reference sourced from a MAPPINGS entry, dropped by a downgraded Fn::If — both counts ZERO',
    properties: {
      Detail: {
        pw: { 'Fn::If': ['IsProd', { 'Fn::FindInMap': ['M', 's', 'pw'] }, 'dev-placeholder'] },
      },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why: 'ISSUE #2850 SHAPE B, second source outside the bag — same zero counts, same silence',
    template: {
      Parameters: { Stage: { Type: 'String' } },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
      Mappings: { M: { s: { pw: TOKEN } } },
    },
  },
  {
    name: 'sibling subtree DROPPED by dispatch order: an intrinsic key beside other keys',
    properties: { Detail: { pw: { Ref: 'PlainParam', nested: { Ref: 'SecretRef' } } } },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      'the SAME CLASS as Shape B, one discarder over: `resolveValue` dispatches on ' +
      'the first matching intrinsic key, so `nested` — and the reference it sources ' +
      'from the parameter Default — is silently dropped, with both counts zero',
    template: {
      Parameters: {
        PlainParam: { Type: 'String', Default: 'public-value' },
        SecretRef: { Type: 'String', Default: TOKEN },
      },
    },
  },
  {
    name: 'Fn::FindInMap 4-arg DefaultValue DISCARDED by a lookup HIT, reference in the default',
    properties: {
      Detail: {
        pw: {
          'Fn::FindInMap': ['M', { Ref: 'Stage' }, 'pw', { DefaultValue: { Ref: 'SecretRef' } }],
        },
      },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      "THE REVIEW ROUND'S BLOCKER. resolveFindInMap resolves DefaultValue lazily, " +
      'only on a lookup MISS — a HIT discards it UNRESOLVED, the resolveIf pattern ' +
      'on a second intrinsic. Deployed with a parameter value that MISSED, AWS ' +
      'holds the default reference decrypted; import binds the Default, hits, and ' +
      'both counts read zero',
    template: {
      Parameters: {
        Stage: { Type: 'String', Default: 'dev' },
        SecretRef: { Type: 'String', Default: TOKEN },
      },
      Mappings: { M: { dev: { pw: 'dev-placeholder' } } },
    },
  },
  {
    name: 'Fn::FindInMap 4-arg with a pure-LITERAL DefaultValue, lookup hits',
    properties: {
      Detail: { pw: { 'Fn::FindInMap': ['M', 'dev', 'pw', { DefaultValue: 'fallback-literal' }] } },
    },
    readback: { Detail: { pw: 'from-map' } },
    expected: { Detail: { pw: 'from-map' } },
    refused: false,
    why:
      'the NEGATIVE control for the DefaultValue arm: a literal default is inert ' +
      'whichever way the deployed lookup went, and literal keys make the selection ' +
      'template-constant',
    template: { Mappings: { M: { dev: { pw: 'from-map' } } } },
  },
  {
    name: 'Fn::FindInMap keyed by a PARAMETER, token in the un-taken mapping entry',
    properties: { Detail: { pw: { 'Fn::FindInMap': ['M', { Ref: 'Stage' }, 'pw'] } } },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      'a non-literal key selects a mapping entry this import cannot prove is the ' +
      'deployed one, so the un-taken entries are discarded template content — and ' +
      'this map holds a reference in one of them, with both bag counts zero',
    template: {
      Parameters: { Stage: { Type: 'String', Default: 'dev' } },
      Mappings: { M: { dev: { pw: 'dev-placeholder' }, prod: { pw: TOKEN } } },
    },
  },
  {
    name: 'Fn::FindInMap keyed by a PARAMETER over a pure-LITERAL map',
    properties: { Detail: { pw: { 'Fn::FindInMap': ['M', { Ref: 'Stage' }, 'pw'] } } },
    readback: { Detail: { pw: 'prod-v' } },
    expected: { Detail: { pw: 'prod-v' } },
    refused: false,
    why:
      'the NEGATIVE control for the keyed arm: whichever entry the deployed lookup ' +
      'took, every value this map can supply is public template text — refusing ' +
      'would cost the region-map idiom its baseline',
    template: {
      Parameters: { Stage: { Type: 'String', Default: 'dev' } },
      Mappings: { M: { dev: { pw: 'dev-v' }, prod: { pw: 'prod-v' } } },
    },
  },
  {
    name: 'Fn::Select with an INTRINSIC index over a list holding a reference',
    properties: {
      Detail: { pw: { 'Fn::Select': [{ Ref: 'Idx' }, [{ Ref: 'SecretRef' }, 'pub-element']] } },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      "THE REVIEW ROUND'S MAJOR. resolveSelect consumes the index RAW — an " +
      'intrinsic index selects undefined here while CloudFormation resolved it at ' +
      'deploy, so the eagerly-decrypted elements are all discarded and AWS holds ' +
      'one of them',
    template: {
      Parameters: {
        Idx: { Type: 'String', Default: '1' },
        SecretRef: { Type: 'String', Default: TOKEN },
      },
    },
  },
  {
    name: 'Fn::Select with a NON-CANONICAL digit-string index over a list holding a reference',
    properties: {
      Detail: { pw: { 'Fn::Select': ['01', [{ Ref: 'SecretRef' }, 'x-element']] } },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      "THE DELTA ROUND'S MAJOR. resolvedList['01'] is a property read, not an " +
      'index — it yields undefined — while CloudFormation integer-parses the ' +
      "index to 1, so '01' diverges exactly like an intrinsic index and a " +
      'digits-only static test admitted it',
    template: { Parameters: { SecretRef: { Type: 'String', Default: TOKEN } } },
  },
  {
    name: 'Fn::Select with a CANONICAL digit-string index over a list holding a reference',
    properties: {
      Detail: { pw: { 'Fn::Select': ['1', [{ Ref: 'SecretRef' }, 'x-element']] } },
    },
    readback: { Detail: { pw: 'x-element' } },
    expected: { Detail: { pw: 'x-element' } },
    refused: false,
    why:
      "the NEGATIVE control for the canonical-form tightening: '1' selects " +
      'element 1 here AND at deploy, so the discarded element 0 was discarded ' +
      'identically on both sides and AWS holds the public literal',
    template: { Parameters: { SecretRef: { Type: 'String', Default: TOKEN } } },
  },
  {
    name: 'Fn::FindInMap keyed by a DYNAMIC-REFERENCE string, balanced by a parameter-sourced sibling',
    properties: {
      A: { 'Fn::FindInMap': ['M', TOKEN, 'pw'] },
      B: { Ref: 'SecretRef2' },
    },
    readback: { A: PLAINTEXT, B: PLAINTEXT_2 },
    refused: true,
    why:
      "THE DELTA ROUND'S MINOR, measured leaking: the key string is DECRYPTED " +
      'before the lookup, so the selected entry depends on the secret deploy-time ' +
      "value; the sibling's added token BALANCES the key's consumed opener " +
      '(raw 1 / persisted 1) and the un-taken entry holds a different secret',
    template: {
      Parameters: { SecretRef2: { Type: 'String', Default: TOKEN_2 } },
      Mappings: {
        M: { [PLAINTEXT]: { pw: 'dev-placeholder' }, prod: { pw: TOKEN } },
      },
    },
  },
  {
    name: 'Fn::Select with an INTRINSIC index over a pure-LITERAL list',
    properties: {
      Detail: { pw: { 'Fn::Select': [{ Ref: 'Idx' }, ['alpha', 'beta']] } },
    },
    readback: { Detail: { pw: 'beta' } },
    expected: { Detail: { pw: 'beta' } },
    refused: false,
    why:
      'the NEGATIVE control for the Select arm: every element AWS could hold is ' +
      'public template text, so the unknown selection discloses nothing',
    template: { Parameters: { Idx: { Type: 'String', Default: '1' } } },
  },
  {
    name: 'Fn::If inside an ARRAY element, reference in the untaken branch',
    properties: {
      Detail: {
        Items: [{ 'Fn::If': ['IsProd', { Ref: 'SecretRef' }, 'dev-placeholder'] }, 'anchor-lit'],
      },
    },
    readback: { Detail: { Items: [PLAINTEXT, 'anchor-lit'] } },
    refused: true,
    why:
      'the ARRAY recursion arm, fenced (parent review measured it unpinned): a ' +
      'discarder inside a list property is the everyday cdk-synth shape ' +
      '(SecurityGroupIds and friends). The sibling literal anchors the ' +
      'positional pairing, so the replay leaks rather than masks',
    template: {
      Parameters: {
        Stage: { Type: 'String' },
        SecretRef: { Type: 'String', Default: TOKEN },
      },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'Fn::Select with a NUMERIC index selecting the reference itself',
    properties: {
      Detail: { pw: { 'Fn::Select': [0, [{ Ref: 'SecretRef' }, 'x-element']] } },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    expected: { Detail: { pw: TOKEN } },
    refused: false,
    why:
      "the NUMBER arm of the static-index test, fenced (parent review: every " +
      'earlier Select row spelled its index as a string or an intrinsic, while ' +
      'the dominant cdk-synth spelling is the bare number). Index 0 selects the ' +
      'same element at deploy, the secret resolves, and the token persists',
    template: { Parameters: { SecretRef: { Type: 'String', Default: TOKEN } } },
  },
  {
    name: 'nested Fn::If inside the TAKEN branch of an outer Fn::If',
    properties: {
      Detail: {
        pw: {
          'Fn::If': [
            'IsTrue',
            { 'Fn::If': ['IsProd', { Ref: 'SecretRef' }, 'dev-ph'] },
            'other-literal',
          ],
        },
      },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      'the SELECTED-branch recursion, fenced: the outer condition holds (its ' +
      'parameter has a Default), so the walk must descend into the taken branch ' +
      'to see the inner downgraded drop — both counts read zero',
    template: {
      Parameters: {
        Stage: { Type: 'String', Default: 'prod' },
        Unbound: { Type: 'String' },
        SecretRef: { Type: 'String', Default: TOKEN },
      },
      Conditions: {
        IsTrue: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] },
        IsProd: { 'Fn::Equals': [{ Ref: 'Unbound' }, 'prod'] },
      },
    },
  },
  {
    name: 'MALFORMED two-argument Fn::If, reference in the true branch',
    properties: {
      Detail: { pw: { 'Fn::If': ['IsProd', { Ref: 'SecretRef' }] } },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      'the malformed-args arm, fenced: resolveIf destructures the missing false ' +
      'branch as undefined and resolves it without throwing, so the downgraded ' +
      'condition persists an ABSENT leaf while the true branch — and whatever ' +
      'AWS holds from it — was discarded unresolved',
    template: {
      Parameters: {
        Stage: { Type: 'String' },
        SecretRef: { Type: 'String', Default: TOKEN },
      },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'Fn::FindInMap keyed by a NUMERIC literal over a map with a token elsewhere',
    properties: { Detail: { pw: { 'Fn::FindInMap': ['M', 1, 'pw'] } } },
    readback: { Detail: { pw: 'one-v' } },
    expected: { Detail: { pw: 'one-v' } },
    refused: false,
    why:
      "the NUMBER/boolean arm of the static-key test, fenced: resolveFindInMap " +
      "String()s the key, so a numeric literal selects the same entry at deploy " +
      'and the un-taken token-bearing entry was discarded identically on both sides',
    template: { Mappings: { M: { '1': { pw: 'one-v' }, prod: { pw: TOKEN } } } },
  },
  {
    name: 'Fn::FindInMap whose MAP NAME is an intrinsic, token in a SIBLING map',
    properties: { Detail: { pw: { 'Fn::FindInMap': [{ Ref: 'MapName' }, 'dev', 'pw'] } } },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      'the whole-Mappings scope fallback, fenced: a dynamic map name means the ' +
      'named-map narrowing cannot apply, and the sibling map holds a reference ' +
      'the deployed lookup could have selected',
    template: {
      Parameters: { MapName: { Type: 'String', Default: 'M' } },
      Mappings: {
        M: { dev: { pw: 'm-dev-v' } },
        S: { x: { y: TOKEN } },
      },
    },
  },
  {
    name: 'downgraded Fn::If nested inside an Fn::Join argument',
    properties: {
      Detail: {
        pw: { 'Fn::Join': ['-', ['pre', { 'Fn::If': ['IsProd', { Ref: 'SecretRef' }, 'dev'] }]] },
      },
    },
    readback: { Detail: { pw: `pre-${PLAINTEXT}` } },
    refused: true,
    why:
      "the generic-recursion tail, fenced: the walk doc claims a nested Fn::If " +
      'inside an Fn::Join argument is still found, and no row exercised the ' +
      'claim — the joined readback embeds the decrypted value mid-string',
    template: {
      Parameters: {
        Stage: { Type: 'String' },
        SecretRef: { Type: 'String', Default: TOKEN },
      },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'TWO intrinsic-shaped keys in one object, both values inert text',
    properties: {
      Detail: { pw: { Ref: 'PlainParam', 'Fn::Sub': '${SecretRef}' } },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      "the parent review's multi-key refinement: dispatch runs the Ref and drops " +
      "the Fn::Sub as a WHOLE INTRINSIC, whose string VALUE is opener-free while " +
      'its semantics pull the secret-bearing parameter — judging the dropped ' +
      "values' text admits it",
    template: {
      Parameters: {
        PlainParam: { Type: 'String', Default: 'plain-endpoint' },
        SecretRef: { Type: 'String', Default: TOKEN },
      },
    },
  },
  {
    name: 'Fn::Select with a NEGATIVE numeric index over a list holding a reference',
    properties: {
      Detail: { pw: { 'Fn::Select': [-1, [{ Ref: 'SecretRef' }, 'x-element']] } },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      'the number arm must vouch only for a real index: resolveSelect refuses a ' +
      'negative index (issue #3574), so no element of the list is ever the ' +
      'deployed value the readback pairs against',
    template: { Parameters: { SecretRef: { Type: 'String', Default: TOKEN } } },
  },
  {
    name: 'ONE-argument Fn::FindInMap resolved through the stringified-undefined keys',
    properties: { Detail: { pw: { 'Fn::FindInMap': ['M'] } } },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      "the malformed-FindInMap arm, fenced on its one SUCCESS-arm route: " +
      "resolveFindInMap String()s the missing keys to 'undefined', so a map " +
      'carrying that literal key resolves cleanly and both counts read zero',
    template: {
      Mappings: { M: { undefined: { undefined: 'undef-v' } } },
    },
  },
  {
    name: 'THREE-argument-plus Fn::Select, numeric index, reference in the list',
    properties: {
      Detail: { pw: { 'Fn::Select': [0, [{ Ref: 'SecretRef' }, 'x-element'], 'extra'] } },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    overRefusal: true,
    why:
      'the malformed-Select arm, fenced: resolveSelect refuses anything but a ' +
      'two-element operand (issue #3574), so nothing would have been deployed or ' +
      'leaked, and the arm refuses the unmodelled shape anyway, which is the ' +
      'fail-closed trade the label records',
    template: { Parameters: { SecretRef: { Type: 'String', Default: TOKEN } } },
  },
  {
    name: 'Fn::FindInMap options object with a NON-DefaultValue sibling carrying a Ref',
    properties: {
      Detail: {
        pw: {
          'Fn::FindInMap': ['M', 'dev', 'pw', { DefaultValue: 'fallback-lit', Other: { Ref: 'SecretRef' } }],
        },
      },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      "the whole-options inertness check, fenced (parent review): resolveFindInMap " +
      'reads ONLY DefaultValue, so the sibling subtree is discarded ' +
      'unconditionally — extracting the one key and judging it alone admitted this',
    template: {
      Mappings: { M: { dev: { pw: 'm-dev-v' } } },
      Parameters: { SecretRef: { Type: 'String', Default: TOKEN } },
    },
  },
  {
    name: 'FIVE-argument Fn::FindInMap, reference in the discarded fifth argument',
    properties: {
      Detail: {
        pw: { 'Fn::FindInMap': ['M', 'dev', 'pw', { DefaultValue: 'x' }, { Ref: 'SecretRef' }] },
      },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      "PARENT ROUND 2's live admit: resolveFindInMap destructures exactly four " +
      'args and IGNORES the rest, so the fifth is discarded WHOLE and unresolved ' +
      '— and the args recursion alone merely descends into the bare Ref instead ' +
      'of judging it inert, with both opener counts zero',
    template: {
      Mappings: { M: { dev: { pw: 'm-dev-v' } } },
      Parameters: { SecretRef: { Type: 'String', Default: TOKEN } },
    },
  },
  {
    name: 'Fn::Select with a static index OUT OF BOUNDS of a literal list',
    properties: {
      Detail: { pw: { 'Fn::Select': [999, [{ Ref: 'SecretRef' }, 'x-element']] } },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      'the other half of the out-of-bounds class the negative-index row opened: ' +
      'index 999 is past the end, resolveSelect refuses it (#6181), and the ' +
      'whole eagerly-decrypted list is discarded — a ' +
      "literal list's length is statically checkable, so vouch only in bounds",
    template: { Parameters: { SecretRef: { Type: 'String', Default: TOKEN } } },
  },
  {
    name: 'Fn::FindInMap with a dynamic key over an INERT named map, token in a SIBLING map',
    properties: { Detail: { pw: { 'Fn::FindInMap': ['M', { Ref: 'Stage' }, 'pw'] } } },
    readback: { Detail: { pw: 'm-dev-v' } },
    expected: { Detail: { pw: 'm-dev-v' } },
    refused: false,
    why:
      'the NEGATIVE control for the named-map NARROWING: the literal map name ' +
      'scopes the inertness question to map M alone, so a token in sibling map S ' +
      '— which this lookup can never select — must not cost the baseline. ' +
      'Collapsing the scope to the whole Mappings section reds exactly this row',
    template: {
      Parameters: { Stage: { Type: 'String', Default: 'dev' } },
      Mappings: {
        M: { dev: { pw: 'm-dev-v' } },
        S: { x: { y: TOKEN } },
      },
    },
  },
  {
    name: 'downgraded Fn::If nested inside a FindInMap KEY argument',
    properties: {
      Detail: {
        pw: {
          'Fn::FindInMap': ['M', { 'Fn::If': ['IsProd', { Ref: 'SecretRef' }, 'dev'] }, 'pw'],
        },
      },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      "the FindInMap args-recursion tail, fenced: the key's nested Fn::If passes " +
      'the keyed check (map M is inert) and only the recursion into the args ' +
      'sees its discarded secret-bearing branch',
    template: {
      Parameters: {
        Stage: { Type: 'String' },
        SecretRef: { Type: 'String', Default: TOKEN },
      },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
      Mappings: { M: { dev: { pw: 'm-dev-v' } } },
    },
  },
  {
    name: 'downgraded Fn::If nested inside a Fn::Select LIST element, index static and in bounds',
    properties: {
      Detail: {
        pw: {
          'Fn::Select': [1, [{ 'Fn::If': ['IsProd', { Ref: 'SecretRef' }, 'dev-el'] }, 'x-element']],
        },
      },
    },
    readback: { Detail: { pw: 'x-element' } },
    refused: true,
    overRefusal: true,
    why:
      'the Select args-recursion tail, fenced: index 1 selects the same element ' +
      'at deploy, so the discarded element 0 — and the branch its Fn::If drops — ' +
      'was discarded identically on both sides and nothing leaks; the recursion ' +
      'refuses the nested discarder anyway, the fail-closed trade the label records',
    template: {
      Parameters: {
        Stage: { Type: 'String' },
        SecretRef: { Type: 'String', Default: TOKEN },
      },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'Fn::If discarding {Ref: AWS::NoValue} — the optional-property idiom',
    properties: {
      Detail: { opt: { 'Fn::If': ['HasOpt', 'real-value', { Ref: 'AWS::NoValue' }] } },
    },
    readback: { Detail: { opt: 'real-value' } },
    expected: { Detail: { opt: 'real-value' } },
    refused: false,
    why:
      'the NEGATIVE control a review round bought: AWS::NoValue is the one ' +
      'intrinsic that cannot have produced a value at deploy either (it means ' +
      'property REMOVAL), so discarding it discards nothing AWS could hold — ' +
      'without the carve-out the most common Fn::If idiom lost its baseline',
    template: {
      Parameters: { Stage: { Type: 'String', Default: 'prod' } },
      Conditions: { HasOpt: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'Fn::If whose condition is ABSENT from the evaluated map, reference in the true branch',
    properties: {
      Detail: { pw: { 'Fn::If': ['NoSuchCondition', { Ref: 'SecretRef' }, 'fallback-literal'] } },
    },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    why:
      'the resolver WARNS and takes the false branch when the condition is not in ' +
      'its context, so nothing throws and both counts read zero — the same silence ' +
      'as Shape B, reached without any Conditions section at all',
    template: { Parameters: { SecretRef: { Type: 'String', Default: TOKEN } } },
  },
  {
    name: 'Fn::If under a DOWNGRADED condition discarding a BENIGN intrinsic',
    properties: {
      Detail: { endpoint: { 'Fn::If': ['IsProd', { Ref: 'PlainParam' }, 'dev-endpoint'] } },
    },
    readback: { Detail: { endpoint: 'prod-public-endpoint' } },
    refused: true,
    overRefusal: true,
    why:
      'the discarded branch is an intrinsic, so the walk cannot vouch for what the ' +
      'deployed condition produced there — refused although this particular ' +
      'parameter is public. The price of not enumerating reference sources',
    template: {
      Parameters: {
        Stage: { Type: 'String' },
        PlainParam: { Type: 'String', Default: 'public-endpoint-value' },
      },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'Fn::If under a DOWNGRADED condition discarding a pure-LITERAL object',
    properties: {
      Detail: { cfg: { 'Fn::If': ['IsProd', { mode: 'prod', size: 3 }, { mode: 'dev' }] } },
    },
    readback: { Detail: { cfg: { mode: 'dev' } } },
    expected: { Detail: { cfg: { mode: 'dev' } } },
    refused: false,
    why:
      'the NEGATIVE control for the discard walk: the discarded branch is pure ' +
      'literals, whose deployed value is the same public template text the walk can ' +
      'read — refusing it would cost the common placeholder pattern its baseline',
    template: {
      Parameters: { Stage: { Type: 'String' } },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    },
  },
  {
    name: 'intrinsic key beside a LITERAL sibling key — dispatch drops only inert text',
    properties: { Detail: { pw: { Ref: 'SecretRef', Extra: 'literal-note' } } },
    readback: { Detail: { pw: PLAINTEXT } },
    expected: { Detail: { pw: TOKEN } },
    refused: false,
    why:
      "the NEGATIVE control for the dispatch-order rule: the dropped sibling is an " +
      'inert literal, and the dispatched Ref resolves the reference into the ' +
      'persisted bag as a token the walk can position on',
    template: { Parameters: { SecretRef: { Type: 'String', Default: TOKEN } } },
  },
  {
    name: 'token inside a KEYED array element, readback REORDERED',
    properties: { Detail: { Items: [{ Name: 'a', Value: TOKEN }, { Name: 'b', Value: 'plain' }] } },
    readback: { Detail: { Items: [{ Name: 'b', Value: 'plain' }, { Name: 'a', Value: PLAINTEXT }] } },
    expected: { Detail: { Items: [{ Name: 'b', Value: 'plain' }, { Name: 'a', Value: TOKEN }] } },
    refused: false,
    why: 'identity-keyed descent pairs by Name, so a reorder is still substituted',
  },
  {
    name: 'token inside an UNKEYED array, readback same length',
    properties: { Detail: { Items: [TOKEN, 'plain'] } },
    readback: { Detail: { Items: [PLAINTEXT, 'plain'] } },
    expected: { Detail: { Items: [TOKEN, 'plain'] } },
    refused: false,
    why: 'the corroborated positional walk pairs index-for-index',
  },
  {
    name: 'token whose SECRET does not exist, so the lookup throws',
    properties: { Detail: { pw: MISSING_TOKEN } },
    readback: { Detail: { pw: PLAINTEXT } },
    refused: true,
    overRefusal: true,
    why: 'a throw carrying any opener refuses, whether or not this one could have paired',
  },

  {
    name: 'ANCESTOR container RESHAPED object -> array',
    properties: { Detail: { pw: TOKEN } },
    readback: { Detail: [PLAINTEXT] },
    expected: { Detail: [SECRET_MASK] },
    refused: false,
    why: 'no position pairs a record key against an array index, so the leaf is masked',
  },
  {
    name: 'ANCESTOR gained a WRAPPER level',
    properties: { Detail: { pw: TOKEN } },
    readback: { Detail: { pw: { Inner: PLAINTEXT } } },
    expected: { Detail: { pw: { Inner: SECRET_MASK } } },
    refused: false,
    why: 'the source leaf is a scalar where the readback has a container — masked, not taken',
  },
  {
    name: 'scalar source leaf PROMOTED to a container',
    properties: { Detail: TOKEN },
    readback: { Detail: { Nested: PLAINTEXT } },
    expected: { Detail: { Nested: SECRET_MASK } },
    refused: false,
    why: 'same divergence one level up, at the top of the bag rather than inside it',
  },
  {
    name: 'identity key AWS CASE-normalised',
    properties: { Detail: { Env: [{ Name: 'db', Value: TOKEN }] } },
    readback: { Detail: { Env: [{ Name: 'DB', Value: PLAINTEXT }] } },
    expected: { Detail: { Env: [{ Name: SECRET_MASK, Value: SECRET_MASK }] } },
    refused: false,
    why:
      'the keyed descent finds no partner for `DB`, so the whole element is refused ' +
      '— the identity field with it, because once the pairing is gone nothing ' +
      'distinguishes a normalised literal from a resolved secret',
  },
  {
    name: 'identity key AWS expanded to an ARN',
    properties: { Detail: { Env: [{ Name: 'A', Value: TOKEN }] } },
    readback: { Detail: { Env: [{ Name: 'arn:aws:x:::A', Value: PLAINTEXT }] } },
    expected: { Detail: { Env: [{ Name: SECRET_MASK, Value: SECRET_MASK }] } },
    refused: false,
    why: 'second spelling of the axis — does the identity round-trip BYTE-identically',
  },
  {
    name: 'UNKEYED array whose sibling literal AWS normalised',
    properties: { Detail: { Items: [TOKEN, 'us-east-1'] } },
    readback: { Detail: { Items: [PLAINTEXT, 'US-EAST-1'] } },
    expected: { Detail: { Items: [SECRET_MASK, SECRET_MASK] } },
    refused: false,
    why: 'the anchors stop corroborating, so the positional walk is not licensed',
  },
  {
    name: 'UNKEYED array AWS REORDERED',
    properties: { Detail: { Items: [TOKEN, 'plain'] } },
    readback: { Detail: { Items: ['plain', PLAINTEXT] } },
    expected: { Detail: { Items: ['plain', SECRET_MASK] } },
    refused: false,
    why:
      'the mirror of the corroborated row above: same two values, order swapped, and ' +
      'the anchor `plain` is SPARED because the source array spells it SOMEWHERE in ' +
      'the refused subtree — the spare set is position-INDEPENDENT, which is why it ' +
      'survives at index 0 where the source spells the token',
  },
  {
    name: 'UNKEYED array whose LENGTH AWS changed',
    properties: { Detail: { Items: [TOKEN, 'plain'] } },
    readback: { Detail: { Items: [PLAINTEXT, 'plain', 'aws-added'] } },
    expected: { Detail: { Items: [SECRET_MASK, 'plain', SECRET_MASK] } },
    refused: false,
    why:
      'index counts differ, the first of the four anchor conditions — the AWS-added ' +
      'element is masked alongside the secret, which is the over-masking the ' +
      'fail-closed direction accepts by design',
  },
  {
    name: 'two LOOKALIKE reference elements in an unkeyed array',
    properties: { Detail: { Items: [{ V: TOKEN }, { V: TOKEN_2 }] } },
    readback: { Detail: { Items: [{ V: PLAINTEXT }, { V: PLAINTEXT_2 }] } },
    expected: { Detail: { Items: [{ V: SECRET_MASK }, { V: SECRET_MASK }] } },
    refused: false,
    why:
      'nothing tells the two elements apart, so pairing them by index would ' +
      "misattribute each secret to the other's expression",
  },
  {
    name: 'a single bare-token element with no literal FRAME',
    properties: { Detail: { Items: [TOKEN] } },
    readback: { Detail: { Items: [PLAINTEXT] } },
    expected: { Detail: { Items: [TOKEN] } },
    refused: false,
    why:
      'a one-element list whose only member is the reference has one place for it, ' +
      'as a scalar member does; the two-element rows stay masked',
  },
  {
    name: 'RAW intrinsic source OBJECT vs STRING readback, resolve does NOT throw',
    properties: { Detail: { pw: { 'Fn::Transform': { Name: 'X', Parameters: { v: TOKEN } } } } },
    readback: { Detail: { pw: PLAINTEXT } },
    expected: { Detail: { pw: SECRET_MASK } },
    refused: false,
    why:
      'the #2846 shape on the ADMITTED path. The four closedByMask rows reach it by ' +
      'THROWING, which is what nearly cost this row: an `Fn::Transform` is left ' +
      'unresolved with nothing thrown, so the classifier admits the resource and the ' +
      'raw object reaches the walk as an unpairable source leaf',
  },
];

function stateFor(row: Row): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'matrix-stack',
    region: 'us-east-1',
    resources: {
      Res: {
        physicalId: 'res-phys',
        resourceType: 'AWS::SQS::Queue',
        properties: structuredClone(row.properties),
      },
    },
    outputs: {},
    lastModified: 0,
  } satisfies StackState;
}

function templateFor(row: Row): CloudFormationTemplate {
  return {
    ...row.template,
    Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: {} } },
  } as CloudFormationTemplate;
}

async function classify(row: Row): Promise<{ refused: boolean; persisted: Record<string, unknown> }> {
  const state = stateFor(row);
  const refusedIds = await resolveImportedProperties(
    state,
    templateFor(row),
    'us-east-1',
    undefined as never,
    getLogger()
  );
  return { refused: refusedIds.has('Res'), persisted: state.resources['Res']!.properties };
}

async function captureVia(
  row: Row,
  persisted: Record<string, unknown>,
  refusedIds: ReadonlySet<string>
): Promise<{ observed: unknown; seen: readonly unknown[] }> {
  const rebuiltIds: ReadonlySet<string> = new Set(['Res']);
  const seen: unknown[] = [];
  const state = stateFor(row);
  state.resources['Res']!.properties = persisted;
  const provider = {
    readCurrentState: async (
      physicalId: string,
      logicalId: string,
      resourceType: string,
      properties: Record<string, unknown>,
      context?: unknown
    ) => {
      seen.push({ physicalId, logicalId, resourceType, properties, context });
      return structuredClone(row.readback);
    },
  };
  const registry = {
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
  } as unknown as Parameters<typeof captureObservedForImportedResources>[1];
  await captureObservedForImportedResources(
    state,
    registry,
    getLogger(),
    new ObservedBaselineRefusals(refusedIds),
    rebuiltIds,
    'reconcile-with-aws'
  );
  return { observed: state.resources['Res']!.observedProperties, seen };
}

describe('cdkd import: which resources may take an observedProperties baseline (issue #2828)', () => {
  it('the table covers every enumerated shape, and both verdicts occur in it', () => {
    // Literal counts on purpose: derived from ROWS, a table that lost its refusing rows would
    // still pass.
    expect(ROWS).toHaveLength(65);
    expect(ROWS.filter((r) => r.refused)).toHaveLength(36);
    expect(ROWS.filter((r) => !r.refused)).toHaveLength(29);
    expect(ROWS.filter((r) => r.overRefusal)).toHaveLength(6);
    expect(
      ROWS.filter((r) => r.overRefusal && !r.refused),
      'an over-refusal that is not a refusal is a contradiction'
    ).toHaveLength(0);
    expect(ROWS.filter((r) => r.closedByMask)).toHaveLength(4);
    expect(
      ROWS.filter((r) => r.closedByMask && !r.refused),
      'a row closed by the mask below is still a REFUSAL at this layer'
    ).toHaveLength(0);
    expect(
      ROWS.filter((r) => r.closedByMask && r.overRefusal),
      'the two exemptions are disjoint: one says the walk COULD pair, the other that it could not'
    ).toHaveLength(0);
    expect(
      ROWS.filter((r) => r.expectedOnReplay !== undefined && !r.closedByMask),
      'expectedOnReplay is the closedByMask branch\'s expected column; on any other row nothing reads it'
    ).toHaveLength(0);
    expect(new Set(ROWS.map((r) => r.name)).size, 'row names are unique').toBe(ROWS.length);
  });

  it('a bag too deep for the discard walk is REFUSED fail-closed, and the import survives (parent-review blocker)', async () => {
    // Depth is bisected, not hard-coded: recursion limits vary with engine stack size and worker
    // call depth.
    const nest = (depth: number): unknown => {
      let value: unknown = 'leaf';
      for (let i = 0; i < depth; i++) value = { a: value };
      return value;
    };
    const debugMock = (getLogger() as unknown as { debug: ReturnType<typeof vi.fn> }).debug;
    const probe = async (depth: number): Promise<{ refused: boolean; walkOverflowed: boolean }> => {
      debugMock.mockClear();
      const state: StackState = {
        version: STATE_SCHEMA_VERSION_CURRENT,
        stackName: 'matrix-stack',
        region: 'us-east-1',
        resources: {
          Res: {
            physicalId: 'res-phys',
            resourceType: 'AWS::SQS::Queue',
            properties: { Deep: nest(depth) } as Record<string, unknown>,
          },
        },
        outputs: {},
        lastModified: 0,
      };
      const refusedIds = await resolveImportedProperties(
        state,
        {
          Resources: { Res: { Type: 'AWS::SQS::Queue', Properties: {} } },
        } as CloudFormationTemplate,
        'us-east-1',
        undefined as never,
        getLogger()
      );
      return {
        refused: refusedIds.has('Res'),
        // Only the walk's own catch prints this, after a resolve that completed.
        walkOverflowed: debugMock.mock.calls.some((call) =>
          String(call[0]).includes('observed-baseline discard walk failed')
        ),
      };
    };
    expect((await probe(64)).refused, 'a shallow plain bag must be admitted').toBe(false);
    // The engine shrinks the frames of a hot function, so which side overflows first can change from
    // one probe to the next: look for any depth the walk overflows at, in several rounds.
    let overflowed = false;
    const refusedAt = async (depth: number): Promise<boolean> => {
      const { refused, walkOverflowed } = await probe(depth);
      if (walkOverflowed) {
        overflowed = true;
        expect(refused, `the walk overflowed at depth ${depth}, so the bag must be refused`).toBe(true);
      }
      return refused;
    };
    for (let round = 0; round < 8 && !overflowed; round++) {
      let lo = 64;
      let hi = 128;
      while (!(await refusedAt(hi))) {
        lo = hi;
        hi *= 2;
        expect(
          hi,
          'no refusing depth found below 2^21 — the walk stopped overflowing?'
        ).toBeLessThan(1 << 21);
      }
      while (lo + 1 < hi && !overflowed) {
        const mid = (lo + hi) >> 1;
        if (await refusedAt(mid)) hi = mid;
        else lo = mid;
      }
    }
    expect(overflowed, 'no probe reached the walk-overflow catch').toBe(true);
  }, 60_000);

  for (const row of ROWS) {
    it(`SAFE: ${row.name}`, async () => {
      const { refused, persisted } = await classify(row);

      if (!refused) {
        const { observed: redacted, seen } = await captureVia(row, persisted, new Set());
        expect(seen, `${row.name}: the provider was not consulted`).toHaveLength(1);
        expect(
          (seen[0] as { physicalId: string; resourceType: string }).physicalId,
          `${row.name}: production must pass the recorded physicalId`
        ).toBe('res-phys');
        expect((seen[0] as { resourceType: string }).resourceType).toBe('AWS::SQS::Queue');
        expect(
          (seen[0] as { logicalId: string }).logicalId,
          `${row.name}: production must pass the record's own logical id`
        ).toBe('Res');
        expect(
          (seen[0] as { properties: unknown }).properties,
          `${row.name}: production must read with the record's persisted properties`
        ).toEqual(persisted);
        expect(
          JSON.stringify(redacted),
          `${row.name}: captured a baseline that still holds the plaintext (${row.why})`
        ).not.toContain(row.needle ?? PLAINTEXT);
        expect(
          row.expected,
          `${row.name}: a non-refused row must declare its expected bag. ` +
            '`not.toContain` alone is satisfied by a redactor returning `{}`, so a ' +
            'row without `expected` silently degrades to an absence check.'
        ).toBeDefined();
        expect(redacted, `${row.name}: wrong bag persisted`).toEqual(row.expected);
      }

      expect(refused, `${row.name}: ${row.why}`).toBe(row.refused);
    });
  }

  it('the premise holds: every refused row was refused over something REAL', async () => {
    let provenByPlaintext = 0;
    let provenByMask = 0;
    let provenByWrongLiteral = 0;
    for (const row of ROWS.filter((r) => r.refused && !r.overRefusal)) {
      const { persisted } = await classify(row);
      const { observed: redacted } = await captureVia(row, persisted, new Set());
      const json = JSON.stringify(redacted);
      const needle = row.needle ?? PLAINTEXT;
      if (row.wrongLiteral !== undefined) {
        expect(json, `${row.name}: the plaintext survived the capture`).not.toContain(needle);
        expect(
          json,
          `${row.name}: refused, but capturing keeps neither the plaintext nor the wrong literal`
        ).toContain(row.wrongLiteral);
        provenByWrongLiteral++;
      } else if (row.closedByMask) {
        expect(
          json,
          `${row.name}: marked closedByMask, but the plaintext survived the capture — ` +
            'the row belongs in the plaintext class, and the fail-closed walk did not fire'
        ).not.toContain(needle);
        expect(
          json,
          `${row.name}: refused, and capturing leaves NEITHER the plaintext nor a mask — ` +
            'nothing was at risk here, so the refusal is unearned and the row is an overRefusal'
        ).toContain(SECRET_MASK);
        expect(
          row.expectedOnReplay,
          `${row.name}: a closedByMask row must declare the bag its replay persists. ` +
            'Without one this branch degrades to a presence check on `***`.'
        ).toBeDefined();
        expect(redacted, `${row.name}: wrong bag on replay`).toEqual(row.expectedOnReplay);
        provenByMask++;
      } else {
        expect(
          json,
          `${row.name}: refused, but capturing would NOT have leaked — the refusal is unearned`
        ).toContain(needle);
        provenByPlaintext++;
      }
    }
    expect(provenByPlaintext, 'the loop ran over every refusal earned by a PLAINTEXT').toBe(25);
    expect(provenByWrongLiteral, 'the loop ran over every refusal earned by a WRONG LITERAL').toBe(1);
    expect(provenByMask, 'the loop ran over every refusal earned by a MASK').toBe(4);
  });
});

async function captureInto(
  resources: Record<string, ResourceState>,
  refusedIds: ReadonlySet<string>,
  readbacks: Record<string, Record<string, unknown> | undefined>,
  rebuiltIds: ReadonlySet<string> = new Set(Object.keys(resources))
): Promise<{ resources: Record<string, ResourceState>; readFor: readonly string[] }> {
  const readFor: string[] = [];
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'marker-stack',
    region: 'us-east-1',
    resources: structuredClone(resources),
    outputs: {},
    lastModified: 0,
  } satisfies StackState;
  const provider = {
    readCurrentState: async (_physicalId: string, logicalId: string) => {
      readFor.push(logicalId);
      return readbacks[logicalId];
    },
  };
  const registry = {
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
  } as unknown as Parameters<typeof captureObservedForImportedResources>[1];
  await captureObservedForImportedResources(
    state,
    registry,
    getLogger(),
    new ObservedBaselineRefusals(refusedIds),
    rebuiltIds,
    'reconcile-with-aws'
  );
  return { resources: state.resources, readFor };
}

describe('cdkd import records its baseline refusal on the state record (issue #2944)', () => {
  it('MARKS a refused logical id, captures nothing for it, and still captures its sibling', async () => {
    const { resources, readFor } = await captureInto(
      {
        Refused: {
          physicalId: 'refused-phys',
          resourceType: 'AWS::SQS::Queue',
          properties: { Password: 'dev-placeholder' },
        },
        Kept: {
          physicalId: 'kept-phys',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'kept' },
        },
      },
      new Set(['Refused']),
      {
        Refused: { Password: PLAINTEXT },
        Kept: { BucketName: 'kept' },
      }
    );

    expect(resources['Refused']!.observedBaselineRefused).toBe(true);
    expect(resources['Refused']!.observedProperties).toBeUndefined();
    expect(readFor).toEqual(['Kept']);
    expect(resources['Kept']!.observedProperties).toEqual({ BucketName: 'kept' });
    expect(
      Object.hasOwn(resources['Kept']!, 'observedBaselineRefused'),
      'an admitted resource must not be marked'
    ).toBe(false);
    expect(JSON.stringify(resources['Refused'])).not.toContain(PLAINTEXT);
  });

  it('CLEARS a marker the record ARRIVED with once BOTH gates pass, whatever the readback does', async () => {
    const { resources, readFor } = await captureInto(
      {
        Cleared: {
          physicalId: 'cleared-phys',
          resourceType: 'AWS::S3::Bucket',
          properties: { BucketName: 'cleared' },
          observedBaselineRefused: true,
        },
        NoReadback: {
          physicalId: 'no-readback-phys',
          resourceType: 'AWS::SQS::Queue',
          properties: { QueueName: 'q' },
          observedBaselineRefused: true,
        },
        StillRefused: {
          physicalId: 'still-refused-phys',
          resourceType: 'AWS::SNS::Topic',
          properties: { TopicName: 't' },
        },
      },
      new Set(['StillRefused']),
      {
        Cleared: { BucketName: 'cleared', Tags: [] },
        NoReadback: undefined,
        StillRefused: { TopicName: 't' },
      }
    );

    // Check absence, not value: a surviving `false` would still serialize into state.json.
    expect(Object.hasOwn(resources['Cleared']!, 'observedBaselineRefused')).toBe(false);
    expect(resources['Cleared']!.observedProperties).toEqual({
      BucketName: 'cleared',
      Tags: [],
    });
    expect(Object.hasOwn(resources['NoReadback']!, 'observedBaselineRefused')).toBe(false);
    expect(resources['NoReadback']!.observedProperties).toBeUndefined();
    expect(resources['StillRefused']!.observedBaselineRefused).toBe(true);
    expect(readFor).toEqual(['Cleared', 'NoReadback']);
  });

  it('does NOT capture or clear for a marked record this run did not REBUILD', async () => {
    const PLAINTEXT = 'THE-REAL-DECRYPTED-SECRET-2944';
    const { resources, readFor } = await captureInto(
      {
        Preserved: {
          physicalId: 'p-preserved',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Value: 'dev-placeholder' },
          observedBaselineRefused: true,
        },
        Rebuilt: {
          physicalId: 'p-rebuilt',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Value: 'rebuilt-from-template' },
          observedBaselineRefused: true,
        },
      },
      new Set<string>(),
      {
        Preserved: { Value: PLAINTEXT },
        Rebuilt: { Value: 'rebuilt-live-value' },
      },
      new Set(['Rebuilt'])
    );

    expect(readFor).toEqual(['Rebuilt']);
    expect(resources['Preserved']!.observedProperties).toBeUndefined();
    expect(resources['Preserved']!.observedBaselineRefused).toBe(true);

    expect(resources['Rebuilt']!.observedProperties).toEqual({
      Value: 'rebuilt-live-value',
    });
    expect(Object.hasOwn(resources['Rebuilt']!, 'observedBaselineRefused')).toBe(false);

    expect(JSON.stringify(resources)).not.toContain(PLAINTEXT);
  });

  it('rebuiltLogicalIdsFrom admits ONLY a row buildStackState would overwrite', () => {
    const template = {
      Resources: {
        Imported: { Type: 'AWS::S3::Bucket', Properties: {} },
        NoPhysicalId: { Type: 'AWS::S3::Bucket', Properties: {} },
        OutOfScope: { Type: 'AWS::S3::Bucket', Properties: {} },
        Failed: { Type: 'AWS::S3::Bucket', Properties: {} },
      },
    } as unknown as Parameters<typeof rebuiltLogicalIdsFrom>[1];
    const rows = [
      {
        logicalId: 'Imported',
        resourceType: 'AWS::S3::Bucket',
        outcome: 'imported',
        physicalId: 'b1',
      },
      { logicalId: 'NoPhysicalId', resourceType: 'AWS::S3::Bucket', outcome: 'imported' },
      {
        logicalId: 'NotInTemplate',
        resourceType: 'AWS::S3::Bucket',
        outcome: 'imported',
        physicalId: 'b2',
      },
      { logicalId: 'OutOfScope', resourceType: 'AWS::S3::Bucket', outcome: 'skipped-out-of-scope' },
      { logicalId: 'Failed', resourceType: 'AWS::S3::Bucket', outcome: 'failed', physicalId: 'b3' },
    ] as unknown as Parameters<typeof rebuiltLogicalIdsFrom>[0];

    const got = rebuiltLogicalIdsFrom(rows, template);
    expect([...got]).toEqual(['Imported']);
    expect(got.has('NoPhysicalId')).toBe(false);
    expect(got.has('NotInTemplate')).toBe(false);
    expect(got.has('OutOfScope')).toBe(false);
    expect(got.has('Failed')).toBe(false);
  });

  it('an UNMARKED record outside the rebuilt set is still captured normally', async () => {
    const { resources, readFor } = await captureInto(
      {
        Preserved: {
          physicalId: 'p-preserved',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Value: 'ordinary' },
        },
      },
      new Set<string>(),
      { Preserved: { Value: 'live-value', Tier: 'Standard' } },
      new Set<string>()
    );

    expect(readFor).toEqual(['Preserved']);
    expect(resources['Preserved']!.observedProperties).toEqual({ Value: 'ordinary', Tier: 'Standard' });
  });
});

describe('the preserved-refusal debug note names no payload beside cdkd import (go-to-k/cdkd#4226)', () => {
  it('describes a logical id or type that is not plain', async () => {
    const { PASTE_PAYLOADS, expectNoCommandBesideDisplay, spansThatRun, withPasteDir } =
      await import('../utils/paste-harness.js');
    for (const { value } of PASTE_PAYLOADS) {
      for (const [logicalId, resourceType] of [
        [value, 'AWS::SSM::Parameter'],
        ['Preserved', value],
      ] as const) {
        const debug = vi.fn();
        const state: StackState = {
          version: STATE_SCHEMA_VERSION_CURRENT,
          stackName: 'marker-stack',
          region: 'us-east-1',
          resources: {
            [logicalId]: {
              physicalId: 'p-preserved',
              resourceType,
              properties: { Value: 'downgraded' },
              observedBaselineRefused: true,
            },
          },
          outputs: {},
          lastModified: 0,
        } satisfies StackState;
        const registry = {
          getProviderFor: () => ({
            provider: { readCurrentState: async () => ({ Value: 'live' }) },
            provisionedBy: 'sdk',
          }),
        } as unknown as Parameters<typeof captureObservedForImportedResources>[1];
        await captureObservedForImportedResources(
          state,
          registry,
          { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Parameters<
            typeof captureObservedForImportedResources
          >[2],
          new ObservedBaselineRefusals(new Set<string>()),
          new Set<string>(),
          'reconcile-with-aws'
        );
        const note = debug.mock.calls
          .map((c) => String(c[0]))
          .find((line) => line.includes('capture SKIPPED for preserved'));
        expect(note, `${logicalId} ${resourceType}`).toBeDefined();
        expect(note).toContain(
          logicalId === value
            ? 'for preserved a logical id that is not a plain identifier (AWS::SSM::Parameter):'
            : 'for preserved Preserved (a resource type that is not a plain identifier):'
        );
        withPasteDir((dir) => {
          expectNoCommandBesideDisplay(note!, value);
          expect(spansThatRun(note!, dir), `${value}: ${note}`).toEqual([]);
        });
      }
    }
  }, 120_000);
});
