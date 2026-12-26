/**
 * go-to-k/cdkd#9438: the parent resolves what it hands a nested stack, so a read of a parameter it
 * passes was never sent as reference text. A read of the child's own default or mapping holding
 * the same reference still was, by a cdkd before #9213, and is sent again.
 */
import { describe, expect, it } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { healUnsentReferences, withTokensThroughParameter } from '../../../src/deployment/unsent-reference-heal.js';
import { handedDownInputs } from '../../../src/cli/commands/diff-recursive/preview-record-heals.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const SECRET = '{{resolve:secretsmanager:app:SecretString:long::}}';
const PASSED = `arn:aws:sns:us-east-1:123456789012:${SECRET}`;

/** How the reader's `Value` reads the reference, and whether the parent hands it down. */
const READS: Record<string, { node: unknown; stored: string; handedDown: boolean }> = {
  'a parameter the parent passes': { node: { Ref: 'P' }, stored: PASSED, handedDown: true },
  'its own default': { node: { Ref: 'Own' }, stored: SECRET, handedDown: false },
  'its own mapping': { node: { 'Fn::FindInMap': ['M', 'a', 'b'] }, stored: SECRET, handedDown: false },
  'its own mapping, at a key a passed parameter picks': {
    node: { 'Fn::FindInMap': ['M', { Ref: 'K' }, 'b'] },
    stored: SECRET,
    handedDown: false,
  },
  "its own mapping, beside a default reading a passed parameter": {
    node: { 'Fn::FindInMap': ['M', 'a', 'b', { DefaultValue: { Ref: 'P' } }] },
    stored: SECRET,
    handedDown: false,
  },
  'its own mapping at a computed key, beside a default reading a passed parameter': {
    node: { 'Fn::FindInMap': ['M', { Ref: 'K' }, 'b', { DefaultValue: { Ref: 'P' } }] },
    stored: SECRET,
    handedDown: false,
  },
  "a computed key's miss, whose default reads a passed parameter": {
    node: { 'Fn::FindInMap': ['M', { Ref: 'Miss' }, 'b', { DefaultValue: { Ref: 'P' } }] },
    stored: PASSED,
    handedDown: true,
  },
  "a mapping's default reading a passed parameter": {
    node: { 'Fn::FindInMap': ['M', 'a', 'none', { DefaultValue: { Ref: 'P' } }] },
    stored: PASSED,
    handedDown: true,
  },
};

const template: CloudFormationTemplate = {
  Parameters: { P: { Type: 'String' }, K: { Type: 'String' }, Miss: { Type: 'String' }, Own: { Type: 'String', Default: SECRET } },
  Mappings: { M: { a: { b: SECRET } } },
  Resources: {},
} as unknown as CloudFormationTemplate;
const parameters: Record<string, unknown> = { P: PASSED, Own: SECRET, K: 'a', Miss: 'zz' };

/** The diff's resolution: references stay text. */
function resolve(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(resolve);
  if (node === null || typeof node !== 'object') return node;
  const record = node as Record<string, unknown>;
  if (typeof record['Ref'] === 'string') return parameters[record['Ref']];
  const find = record['Fn::FindInMap'] as unknown[] | undefined;
  if (find !== undefined) {
    const [map, top, second, options] = find as [string, unknown, unknown, { DefaultValue?: unknown }?];
    const hit = (template.Mappings as Record<string, Record<string, Record<string, unknown>>>)[map]?.[
      String(resolve(top))
    ]?.[String(resolve(second))];
    return hit ?? resolve(options?.DefaultValue);
  }
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, resolve(v)]));
}

async function heal(read: (typeof READS)[string], inline: boolean, inherited: boolean) {
  const properties = { Name: '/r', Type: 'String', Value: read.node, ...(inline && { Tags: { N: SECRET } }) };
  const record: ResourceState = {
    physicalId: '/r',
    resourceType: 'AWS::SSM::Parameter',
    properties: { Name: '/r', Type: 'String', Value: read.stored, ...(inline && { Tags: { N: SECRET } }) },
    attributes: {},
    dependencies: [],
    // What this cdkd records where it resolved the reference; a cdkd before #9213 recorded
    // nothing for a parameter or a mapping that it sent as text.
    ...(read.handedDown && { referenceProvenance: { [SECRET]: { region: 'us-east-1' } } }),
  } as ResourceState;
  const resources = { Reader: record };
  await healUnsentReferences({
    resources,
    stateVersion: read.handedDown ? 19 : 11,
    template: { ...template, Resources: { Reader: { Type: 'AWS::SSM::Parameter', Properties: properties } } },
    parameters,
    conditions: {},
    resolve: async (value) => resolve(value),
    compareProperties: (type, a, b) => new DiffCalculator().compareProperties(type, a, b),
    isInheritedSecret: (token) => inherited && token === SECRET,
    handedDownParameters: new Set(inherited ? ['P', 'K', 'Miss'] : []),
    inheritedProvenance: undefined,
    region: 'us-east-1',
    warn: () => undefined,
  });
  return resources.Reader.unsettledProperties ?? [];
}

const CASES = Object.keys(READS).flatMap((read) =>
  [false, true].flatMap((inline) => [false, true].map((inherited) => ({ read, inline, inherited })))
);

describe('a nested stack read the parent hands down, beside reads of its own (#9438)', () => {
  it('covers every read, with and without an inline read and a handed-down token', () => {
    expect(CASES).toHaveLength(8 * 2 * 2);
  });

  it.each(CASES)('$read, inline read: $inline, handed down: $inherited', async ({ read, inline, inherited }) => {
    const { handedDown } = READS[read]!;
    const unsettled = await heal(READS[read]!, inline, inherited);
    // A read of the child's own source was sent as text whatever the parent hands down; a passed
    // one only where nothing says the parent resolved it and the resource also reads it inline.
    const sentAgain = !handedDown || (inline && !inherited);
    expect(unsettled).toEqual(sentAgain ? ['Value'] : []);
  });
});

describe("a row's parameter read of a reference its stack was handed, or holds itself (#9438)", () => {
  // The row is in a nested stack handed `P`; its own `Own` defaults to the same reference.
  const marked = (node: unknown): boolean =>
    withTokensThroughParameter(undefined, { X: node }, new Map([['X', new Set([SECRET])]]), {
      template,
      conditions: {},
      isInheritedSecret: (token) => token === SECRET,
      handedDownParameters: new Set(['P']),
      inheritedProvenance: undefined,
    })?.get(SECRET)?.throughParameter === true;

  it('a stack default it passes on is a reference handed down unresolved, as before #9213', () => {
    expect(marked({ Ref: 'Own' })).toBe(true);
    expect(marked({ 'Fn::FindInMap': ['M', 'a', 'b'] })).toBe(true);
    expect(marked({ 'Fn::FindInMap': ['M', { Ref: 'P' }, 'b'] })).toBe(true);
    expect(marked({ 'Fn::FindInMap': ['M', 'a', 'b', { DefaultValue: { Ref: 'P' } }] })).toBe(true);
    // One read of its own among several is enough.
    expect(marked(['x', { Ref: 'P' }, { Ref: 'Own' }])).toBe(true);
  });

  it('a parameter its parent passed was resolved by the parent', () => {
    expect(marked({ Ref: 'P' })).toBe(false);
    expect(marked({ 'Fn::FindInMap': ['M', 'a', 'none', { DefaultValue: { Ref: 'P' } }] })).toBe(false);
  });
});

describe("what `cdkd diff` counts as handed down (#9438)", () => {
  const OTHER = '{{resolve:secretsmanager:app:SecretString:other::}}';

  it('a nested stack: the references and parameters its parent passes, and nothing else', () => {
    const inputs = handedDownInputs(
      { handedDownTokens: new Set([SECRET]), parameters: { P: PASSED } },
      new Set([SECRET]),
      undefined
    );
    expect(inputs.isInheritedSecret(SECRET)).toBe(true);
    expect(inputs.isInheritedSecret(OTHER)).toBe(false);
    expect([...inputs.handedDownParameters]).toEqual(['P']);
  });

  it('a top-level stack is handed nothing, its --parameters included', () => {
    const inputs = handedDownInputs({ parameters: { P: SECRET } }, undefined, undefined);
    expect(inputs.isInheritedSecret(SECRET)).toBe(false);
    expect([...inputs.handedDownParameters]).toEqual([]);
  });
});
