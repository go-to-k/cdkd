/**
 * go-to-k/cdkd#7284: a nested-stack row's bag must reach its child whenever it
 * carries the `sub-floor` evidence, even with no entry of its own. A row
 * reading a pass-through of a 1-3 character secret holds no value above the
 * scan's floor, so a gate on the bag's values alone handed the child nothing
 * and the child stored the secret in plaintext.
 */
import { NO_HELD_NOECHO } from '../../../src/deployment/held-noecho-references.js';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  buildResolverContext,
  type ResolverContextDeps,
} from '../../../src/deployment/deploy-engine/resolver-context.js';
import {
  carriesInheritedRedaction,
  keepsInheritedSubFloorText,
} from '../../../src/deployment/secret-redaction/nested-stack/inherited-parameters.js';
import {
  attributionRefusedParameters,
  inheritedSubFloorPlaintexts,
  markAttributionRefusedParameter,
} from '../../../src/deployment/secret-redaction/nested-stack/parameter-tables.js';
import {
  inheritNestedStackParameterAssociations,
  recordLogOnlyValue,
} from '../../../src/deployment/secret-redaction.js';
import type { RecordedSecretValues } from '../../../src/deployment/secret-redaction.js';
import { recordProvenPublicExpression } from '../../../src/deployment/secret-redaction/mask-only.js';
import { publicReferencesOf } from '../../../src/deployment/masked-property-fingerprints/public-references.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { resolveOutputs } from '../../../src/deployment/deploy-engine/outputs.js';
import { redactOutputs } from '../../../src/deployment/deploy-engine/masking.js';

function markedOnly(): RecordedSecretValues {
  const bag: RecordedSecretValues = new Map();
  markAttributionRefusedParameter(bag, 'Five', 'sub-floor');
  return bag;
}

function carriedOnly(): RecordedSecretValues {
  const bag: RecordedSecretValues = new Map();
  inheritedSubFloorPlaintexts.set(bag, new Set(['q7']));
  return bag;
}

describe('carriesInheritedRedaction (go-to-k/cdkd#7284)', () => {
  it('is false for no bag and for an empty one', () => {
    expect(carriesInheritedRedaction(undefined)).toBe(false);
    expect(carriesInheritedRedaction(new Map())).toBe(false);
  });

  it('is true for a maskable value, a log-only needle, a mark or a carried short secret', () => {
    expect(carriesInheritedRedaction(new Map([['long-enough-plaintext', '{{resolve:ssm:/x}}']]))).toBe(true);
    const logOnly: RecordedSecretValues = new Map();
    recordLogOnlyValue(logOnly, 'hunter2-noecho');
    expect(carriesInheritedRedaction(logOnly)).toBe(true);
    expect(carriesInheritedRedaction(markedOnly())).toBe(true);
    expect(carriesInheritedRedaction(carriedOnly())).toBe(true);
  });
});

describe("a child resource's resolver context inherits a bag holding only the evidence (go-to-k/cdkd#7284)", () => {
  function contextFor(inheritedSecrets: RecordedSecretValues) {
    const deps = {
      options: { inheritedSecrets },
      stateBackend: {},
      resolver: { resolve: vi.fn() },
      secretsRun: () => ({}),
      noEchoRun: () => ({ heldReferences: NO_HELD_NOECHO }),
      healBaseline: () => ({}),
      attributeHealer: () => ({ heal: vi.fn() }),
      recordedImports: () => [],
      recordedOutputReads: () => [],
      runProducerRegionEvidence: () => undefined,
      runStackIdTail: () => undefined,
      signalReceiverStackId: () => undefined,
    } as unknown as ResolverContextDeps;
    return buildResolverContext(deps, { template: { Resources: {} }, resources: {} }, 'Child');
  }

  it('copies a mark onto the resource bag', () => {
    const bag = contextFor(markedOnly()).recordedSecretValues!;
    expect(attributionRefusedParameters.get(bag)?.get('Five')).toBe('sub-floor');
  });

  it("hands the bag on as the resolver's inheritedSecrets, whose --verbose lines read the marks", () => {
    const parent = markedOnly();
    expect(contextFor(parent).inheritedSecrets).toBe(parent);
    expect(contextFor(new Map()).inheritedSecrets).toBeUndefined();
  });

  it('copies the carried short secrets onto the resource bag', () => {
    const bag = contextFor(carriedOnly()).recordedSecretValues!;
    expect([...(inheritedSubFloorPlaintexts.get(bag) ?? [])]).toEqual(['q7']);
  });
});

describe("a child's Outputs pass inherits a bag holding only the evidence (go-to-k/cdkd#7284)", () => {
  it('masks an output reading the marked parameter rather than storing the short secret', async () => {
    const parent: RecordedSecretValues = new Map();
    markAttributionRefusedParameter(parent, 'Five', 'sub-floor');
    inheritedSubFloorPlaintexts.set(parent, new Set(['q7']));
    const template = {
      Parameters: { Five: { Type: 'String' } },
      Resources: {},
      Outputs: { O: { Value: { 'Fn::Join': ['', ['gc-', { Ref: 'Five' }]] } } },
    } as CloudFormationTemplate;
    const engine = new DeployEngine(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { dryRun: false, inheritedSecrets: parent } as never,
      'us-east-1'
    );
    const resolved = await resolveOutputs(
      engine.outputsRun,
      engine.outputsDeps(),
      template,
      {},
      'Parent~Child',
      template,
      { Five: 'zq7' }
    );
    const persisted = redactOutputs(engine.maskingDeps(), redactOutputs(engine.maskingDeps(), resolved));
    expect(JSON.stringify(persisted)).not.toContain('q7');
  });
});

describe('what the carried set holds, and what an answer outside it is (go-to-k/cdkd#7284)', () => {
  it("carries a parent's short secret and an ancestor's, never a short mask-only value", () => {
    const grand: RecordedSecretValues = new Map([['q7', '{{resolve:ssm:/app/pin}}']]);
    const parent: RecordedSecretValues = new Map([['1', '***']]);
    inheritNestedStackParameterAssociations(parent, grand);
    const child: RecordedSecretValues = new Map();
    inheritNestedStackParameterAssociations(child, parent);
    // `1` would mask every read spelling `us-east-1`.
    expect([...(inheritedSubFloorPlaintexts.get(child) ?? [])]).toEqual(['q7']);
  });

  it('treats an answer that is not text as keeping the secret (fail closed)', () => {
    expect(keepsInheritedSubFloorText(42, carriedOnly())).toBe(true);
    expect(keepsInheritedSubFloorText(['plain', 7], carriedOnly())).toBe(true);
    expect(keepsInheritedSubFloorText(['plain', 'gc-{{resolve:ssm:/app/pin}}'], carriedOnly())).toBe(false);
    expect(keepsInheritedSubFloorText('xq7', carriedOnly())).toBe(true);
  });
});

// go-to-k/cdkd#7288 review: a proven-public `ssm` value EQUAL to a short secret
// an ancestor held has no hash recorded -- a 1-3 character value is
// brute-forced from one -- whether the pin is a key of the bag (depth 2) or
// only in the set carried with the mark (depth 3).
describe('a public ssm value equal to a carried short secret is never hashed (go-to-k/cdkd#7288)', () => {
  const TOKEN = '{{resolve:ssm:/app/public}}';
  it('refuses the carried twin of a bag key, and keeps an unrelated value', () => {
    const asKey: RecordedSecretValues = new Map([['q7', '{{resolve:ssm-secure:/app/pin}}']]);
    recordProvenPublicExpression(asKey, TOKEN, 'q7');
    expect(publicReferencesOf(asKey)(TOKEN)).toBeUndefined();

    const carried = carriedOnly();
    recordProvenPublicExpression(carried, TOKEN, 'q7');
    expect(publicReferencesOf(carried)(TOKEN)).toBeUndefined();

    const other = carriedOnly();
    recordProvenPublicExpression(other, TOKEN, 'public-value');
    expect(publicReferencesOf(other)(TOKEN)).toEqual({ value: 'public-value' });
  });
});
