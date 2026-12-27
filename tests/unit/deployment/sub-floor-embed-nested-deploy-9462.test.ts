/**
 * go-to-k/cdkd#9462, the deploy route: a `NoEcho` value below the value scan's floor, embedded by
 * the parent in a longer string handed to a nested stack, prints in no resolver line of the child,
 * the grandchild or the stack after it. Each child engine runs as `child-deploy.ts` runs it: handed
 * `inheritedSecrets` only when `carriesInheritedRedaction` holds, under its row's cut names.
 * Differential: two values of the same shape, and every line must be identical.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const lines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const capture = (...args: unknown[]): void => {
    lines.push(args.map(String).join(' '));
  };
  const fns = {
    setLevel: vi.fn(),
    debug: capture,
    info: capture,
    warn: capture,
    error: capture,
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => {
  const make = (): Record<string, unknown> => {
    const clients: Record<string, unknown> = {
      sts: { send: async () => ({ Account: '123456789012' }) },
    };
    clients['withRegion'] = () => make();
    return clients;
  };
  return { getAwsClients: () => make() };
});

const { IntrinsicFunctionResolver, resetAccountInfoCache } = await import(
  '../../../src/deployment/intrinsic-function-resolver.js'
);
const { recordNestedStackParameterExpressions } = await import(
  '../../../src/deployment/secret-redaction/nested-stack/record-parameter-expressions.js'
);
const { inheritNestedStackParameterAssociations, carriesInheritedRedaction } = await import(
  '../../../src/deployment/secret-redaction/nested-stack/inherited-parameters.js'
);
const { handedOnCutParameters, withCutParameters } = await import(
  '../../../src/deployment/secret-redaction/cut-parameter-scope.js'
);

const VALUE_PAIRS: Record<string, readonly [string, string]> = {
  three: ['Q-7', 'K-3'],
  two: ['Q7', 'K3'],
  one: ['Q', 'K'],
};

/** How the parent embeds its `NoEcho` `S` in the string it hands the child's `W`. */
const EMBEDS: Record<string, unknown> = {
  Sub: { 'Fn::Sub': 'p${S}' },
  SubVar: { 'Fn::Sub': ['p${X}', { X: { Ref: 'S' } }] },
  Join: { 'Fn::Join': ['', ['p', { Ref: 'S' }, '-z']] },
  If: { 'Fn::If': ['Yes', { 'Fn::Sub': 'p${S}' }, 'other'] },
  // An element of a `NoEcho` list, and the digits of a `NoEcho` `Number`.
  List: { 'Fn::Join': ['', ['p', { 'Fn::Select': [0, { Ref: 'L' }] }]] },
  Number: { 'Fn::Sub': 'p${N}' },
};

/** Digits of the value's shape, so a pair's two `Number` values differ in every position. */
const digitsOf = (value: string): string => [...value].map((c) => c.charCodeAt(0) % 10).join('');
const parentParameters = (value: string) => ({ S: value, L: [value, 'tail'], N: digitsOf(value) });
const PARENT_PARAMETERS = {
  S: { Type: 'String', NoEcho: true },
  L: { Type: 'CommaDelimitedList', NoEcho: true },
  N: { Type: 'Number', NoEcho: true },
};

/** A whole `Parameters` block chosen by `Fn::If`, which names no parameter of its own. */
const IF_BLOCK = Symbol('if-block');

const READS = (name: string) => [
  { Ref: name },
  { 'Fn::Join': ['+', [{ Ref: name }, 'c']] },
  { 'Fn::Sub': `\${${name}}+d` },
  { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: name }] }] },
  { 'Fn::Equals': [{ Ref: name }, 'zz'] },
];

/** How a stack hands the parameter it was handed on to the next one. */
const HAND_ONS = (name: string): Record<string, unknown> => ({
  Ref: { Ref: name },
  Sub: { 'Fn::Sub': `\${${name}}` },
  Join: { 'Fn::Join': ['', [{ Ref: name }, 'g']] },
  Cut: { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: name }] }] },
});

const STACK = 'AWS::CloudFormation::Stack';
const PARENT = {
  Parameters: PARENT_PARAMETERS,
  Resources: {},
} as unknown as CloudFormationTemplate;
const CHILD = {
  Parameters: { W: { Type: 'String' }, G: { Type: 'String' }, H: { Type: 'String' } },
  Resources: {},
} as unknown as CloudFormationTemplate;

async function deployChain(
  value: string,
  embed: unknown,
  handOn: string
): Promise<{ lines: string[]; handed: unknown }> {
  lines.length = 0;
  resetAccountInfoCache();
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const engine = (inherited: Map<string, string>, parameters: Record<string, unknown>) => {
    const bag = new Map<string, string>();
    const passed = carriesInheritedRedaction(inherited);
    if (passed) inheritNestedStackParameterAssociations(bag, inherited);
    return {
      template: CHILD,
      resources: {},
      parameters,
      conditions: { Yes: true },
      ...(passed && { inheritedSecrets: inherited }),
      recordedSecretValues: bag,
    };
  };
  /** One stack's row handing `from` on as `to`, then the next stack reading `to`. */
  const hop = async (
    stack: ReturnType<typeof engine>,
    from: string,
    to: string,
    depth: number
  ): Promise<void> => {
    const source = { Parameters: { [to]: HAND_ONS(from)[handOn] } };
    const row = engine(stack.inheritedSecrets ?? new Map(), stack.parameters);
    const resolved = (await resolver.resolve(source, row as never)) as {
      Parameters: Record<string, unknown>;
    };
    recordNestedStackParameterExpressions(row.recordedSecretValues, STACK, resolved, source);
    await withCutParameters(handedOnCutParameters(row.recordedSecretValues), async () => {
      const next = engine(row.recordedSecretValues, { [to]: resolved.Parameters[to] });
      for (const read of READS(to)) await resolver.resolve(read, next as never);
      if (depth > 0) await hop(next, to, 'H', depth - 1);
    });
  };
  const parentBag = new Map<string, string>();
  // A node of its own per run: a note on a node outlives the run that made it.
  const source = {
    Parameters:
      embed === IF_BLOCK
        ? { 'Fn::If': ['Yes', { W: { 'Fn::Sub': 'p${S}' } }, { W: 'x' }] }
        : { W: structuredClone(embed) },
  };
  const handed = (await resolver.resolve(source, {
    template: PARENT,
    resources: {},
    parameters: parentParameters(value),
    conditions: { Yes: true },
    recordedSecretValues: parentBag,
  } as never)) as { Parameters: { W: unknown } };
  recordNestedStackParameterExpressions(parentBag, STACK, handed, source);
  await withCutParameters(handedOnCutParameters(parentBag), async () => {
    const child = engine(parentBag, { W: handed.Parameters.W });
    for (const read of READS('W')) await resolver.resolve(read, child as never);
    await hop(child, 'W', 'G', 1);
  });
  return { lines: [...lines], handed: handed.Parameters.W };
}

describe('a deploy prints no sub-floor NoEcho value a parent embeds in a nested parameter (#9462)', () => {
  for (const [pairName, values] of Object.entries(VALUE_PAIRS)) {
    for (const [embedName, embed] of [...Object.entries(EMBEDS), ['IfBlock', IF_BLOCK] as const]) {
      for (const handOn of Object.keys(HAND_ONS('W'))) {
        it(`${pairName}: embedded by ${embedName}, handed on by ${handOn}`, async () => {
          const runs: string[][] = [];
          for (const value of values) {
            const { lines: run, handed } = await deployChain(value, embed, handOn);
            // Display only: the child still receives the real text.
            expect(String(handed)).toContain(embedName === 'Number' ? digitsOf(value) : value);
            expect(run.some((line) => line.includes('Resolved Ref to parameter: W'))).toBe(true);
            expect(run.some((line) => line.includes('Resolved Ref to parameter: H'))).toBe(true);
            runs.push(run);
          }
          expect(runs[1]).toEqual(runs[0]);
        });
      }
    }
  }

  it('control: a NoEcho value at the floor embedded the same way marks no nested parameter', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const parentBag = new Map<string, string>();
    const source = { Parameters: { W: { 'Fn::Sub': 'p${S}' } } };
    const handed = (await resolver.resolve(source, {
      template: PARENT,
      resources: {},
      parameters: parentParameters('Q7-Z9'),
      recordedSecretValues: parentBag,
    } as never)) as { Parameters: { W: unknown } };
    recordNestedStackParameterExpressions(parentBag, STACK, handed, source);
    expect(handed.Parameters.W).toBe('pQ7-Z9');
    expect(handedOnCutParameters(parentBag)).toBeUndefined();
  });

  it('control: a public parameter beside a short NoEcho one in the same row is not marked', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const parentBag = new Map<string, string>();
    const source = {
      Parameters: { W: { 'Fn::Sub': 'p${S}' }, Q: { 'Fn::Sub': 'p${Pub}' } },
    };
    const handed = (await resolver.resolve(source, {
      template: { ...PARENT, Parameters: { ...PARENT_PARAMETERS, Pub: { Type: 'String' } } },
      resources: {},
      parameters: { ...parentParameters('Q-7'), Pub: 'public-1' },
      recordedSecretValues: parentBag,
    } as never)) as { Parameters: { W: unknown; Q: unknown } };
    recordNestedStackParameterExpressions(parentBag, STACK, handed, source);
    expect(handedOnCutParameters(parentBag)).toEqual(new Set(['W']));
  });

  it('control: a public parameter embedded the same way prints in the child', async () => {
    const runs: string[][] = [];
    for (const value of VALUE_PAIRS['three']!) {
      lines.length = 0;
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      const parentBag = new Map<string, string>();
      // A node of its own: a note on a node outlives the run that made it.
      const source = { Parameters: { W: { 'Fn::Sub': 'p${S}' } } };
      const handed = (await resolver.resolve(source, {
        template: { Parameters: { S: { Type: 'String' } }, Resources: {} },
        resources: {},
        parameters: { S: value },
        recordedSecretValues: parentBag,
      } as never)) as { Parameters: { W: unknown } };
      recordNestedStackParameterExpressions(parentBag, STACK, handed, source);
      expect(handedOnCutParameters(parentBag)).toBeUndefined();
      await resolver.resolve({ Ref: 'W' }, {
        template: CHILD,
        resources: {},
        parameters: { W: handed.Parameters.W },
        recordedSecretValues: new Map(),
      } as never);
      runs.push([...lines]);
    }
    expect(runs[0]).toContain('Resolved Ref to parameter: W resolved to pQ-7');
    expect(runs[1]).not.toEqual(runs[0]);
  });
});
