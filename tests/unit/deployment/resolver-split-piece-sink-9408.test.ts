/**
 * go-to-k/cdkd#9408: no resolver log line depends on the value of a `NoEcho`
 * parameter cut into pieces below the value scan's floor.
 *
 * Generated over intrinsic shapes x piece positions x delimiters (the empty one,
 * which cuts single characters, and a non-empty one cutting 2-character pieces)
 * x routes (`Conditions`, and a resource property resolved with a pass bag).
 * Each case resolves twice, with two `NoEcho` values of the same length and the
 * same delimiter positions, and asserts that every debug / info / warn line and
 * every error message is IDENTICAL across the two: a line that printed any
 * piece would differ. It also asserts the resolved value is the real one
 * (display only) and that the shape logged its own line or refused by name.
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
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ec2: {
      send: vi.fn(async () => {
        const e = new Error('You are not authorized to perform this operation.');
        e.name = 'UnauthorizedOperation';
        throw e;
      }),
    },
  }),
}));

const { IntrinsicFunctionResolver, resetAccountInfoCache } = await import(
  '../../../src/deployment/intrinsic-function-resolver.js'
);
const { recordNestedStackParameterExpressions } = await import(
  '../../../src/deployment/secret-redaction/nested-stack/record-parameter-expressions.js'
);
const { inheritNestedStackParameterAssociations } = await import(
  '../../../src/deployment/secret-redaction/nested-stack/inherited-parameters.js'
);

/** Same length, same `-` position, no character shared with each other. */
const VALUES = ['Q7-Z9', 'K3-X5'] as const;
const DELIMITERS = ['', '-'] as const;

const ref = { Ref: 'S' };
const piece = (delimiter: string, index: number) => ({
  'Fn::Select': [index, { 'Fn::Split': [delimiter, ref] }],
});

interface Shape {
  readonly name: string;
  /** The line the shape's own intrinsic logs. */
  readonly prefix: string;
  readonly node: (p: unknown) => unknown;
  /** The real value over the piece's plaintext; `undefined` when the shape refuses. */
  readonly value: (text: string) => unknown;
  readonly conditions?: false;
}

const SHAPES: Shape[] = [
  { name: 'Select', prefix: 'Resolved Fn::Select:', node: (p) => p, value: (t) => t },
  {
    name: 'Join',
    prefix: 'Resolved Fn::Join:',
    node: (p) => ({ 'Fn::Join': ['+', [p, 'a']] }),
    value: (t) => `${t}+a`,
  },
  {
    name: 'Sub',
    prefix: 'Resolved Fn::Sub:',
    node: (p) => ({ 'Fn::Sub': ['${V}+s', { V: p }] }),
    value: (t) => `${t}+s`,
  },
  {
    name: 'FindInMap key',
    prefix: 'Resolved Fn::FindInMap:',
    node: (p) => ({ 'Fn::FindInMap': ['M', p, 'k'] }),
    value: () => 'mapped',
  },
  {
    name: 'Base64',
    prefix: 'Resolved Fn::Base64:',
    node: (p) => ({ 'Fn::Base64': p }),
    value: (t) => Buffer.from(t).toString('base64'),
  },
  {
    name: 'Equals',
    prefix: 'Resolved Fn::Equals:',
    node: (p) => ({ 'Fn::Equals': [p, 'zz'] }),
    value: () => false,
  },
  {
    name: 'Select over a list of pieces',
    prefix: 'Resolved Fn::Select:',
    node: (p) => ({ 'Fn::Select': [1, [p, p]] }),
    value: (t) => t,
  },
  {
    name: 'Split of a piece',
    prefix: 'Resolved Fn::Split:',
    node: (p) => ({ 'Fn::Select': [0, { 'Fn::Split': ['', p] }] }),
    value: (t) => t[0],
  },
  {
    name: 'If branch',
    prefix: 'Resolved Fn::If:',
    node: (p) => ({ 'Fn::If': ['Yes', p, 'n'] }),
    value: (t) => t,
    conditions: false,
  },
  {
    name: 'Cidr ipBlock',
    prefix: 'Resolving Fn::Cidr:',
    node: (p) => ({ 'Fn::Cidr': [p, 1, 8] }),
    value: () => undefined,
    conditions: false,
  },
  {
    name: 'GetAZs region',
    prefix: 'Fn::GetAZs',
    node: (p) => ({ 'Fn::GetAZs': p }),
    value: () => undefined,
    conditions: false,
  },
];

function template(value: string, conditions?: Record<string, unknown>): CloudFormationTemplate {
  const keys: Record<string, { k: string }> = {};
  for (const delimiter of DELIMITERS) {
    for (const p of value.split(delimiter)) keys[p] = { k: 'mapped' };
  }
  return {
    Parameters: { S: { Type: 'String', NoEcho: true } },
    Mappings: { M: keys },
    ...(conditions && { Conditions: conditions }),
    Resources: {},
  } as unknown as CloudFormationTemplate;
}

interface Run {
  readonly lines: string[];
  readonly value?: unknown;
  readonly error?: string;
}

type Route = 'conditions' | 'property' | 'nested';

const STACK = 'AWS::CloudFormation::Stack';
const CHILD = {
  Parameters: { P: { Type: 'String' }, Out: { Type: 'String' } },
  Resources: {},
} as unknown as CloudFormationTemplate;
const CHILD_READS = [{ Ref: 'P' }, { 'Fn::Join': ['+', [{ Ref: 'P' }, 'c']] }];

/** The parent hands the piece to a child's `P`, the child hands `P` to a grandchild's `P`. */
async function runNested(
  resolver: InstanceType<typeof IntrinsicFunctionResolver>,
  value: string,
  node: unknown
): Promise<unknown> {
  const parentBag = new Map<string, string>();
  const handed = await resolver.resolve(node, {
    template: template(value),
    resources: {},
    parameters: { S: value },
    conditions: { Yes: true },
    recordedSecretValues: parentBag,
  } as never);
  recordNestedStackParameterExpressions(
    parentBag,
    STACK,
    { Parameters: { P: handed } },
    { Parameters: { P: node } }
  );
  let inherited = parentBag;
  for (const level of ['child', 'grandchild']) {
    const bag = new Map<string, string>();
    inheritNestedStackParameterAssociations(bag, inherited);
    const context = {
      template: CHILD,
      resources: {},
      parameters: { P: handed, Out: 'x' },
      inheritedSecrets: inherited,
      recordedSecretValues: bag,
    };
    for (const read of CHILD_READS) await resolver.resolve(read, context as never);
    if (level === 'child') {
      const source = { Parameters: { P: { Ref: 'P' } } };
      const resolved = await resolver.resolve(source, context as never);
      recordNestedStackParameterExpressions(bag, STACK, resolved, source);
    }
    inherited = bag;
  }
  return handed;
}

async function run(route: Route, value: string, node: unknown): Promise<Run> {
  lines.length = 0;
  resetAccountInfoCache();
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  try {
    if (route === 'nested') {
      const handed = await runNested(resolver, value, node);
      return { lines: [...lines], value: handed };
    }
    if (route === 'conditions') {
      const verdicts = await resolver.evaluateConditions({
        template: template(value, { C: { 'Fn::Equals': [node, 'zz'] } }),
        resources: {},
        parameters: { S: value },
      } as never);
      return { lines: [...lines], value: verdicts['C'] };
    }
    const resolved = await resolver.resolve(node, {
      template: template(value),
      resources: {},
      parameters: { S: value },
      conditions: { Yes: true },
      recordedSecretValues: new Map(),
    } as never);
    return { lines: [...lines], value: resolved };
  } catch (error) {
    return { lines: [...lines], error: error instanceof Error ? error.message : String(error) };
  }
}

describe('a NoEcho value cut below the floor prints no piece (#9408)', () => {
  for (const route of ['conditions', 'property', 'nested'] as const) {
    for (const delimiter of DELIMITERS) {
      const positions = VALUES[0].split(delimiter).length;
      for (const shape of SHAPES) {
        if (route === 'conditions' && shape.conditions === false) continue;
        if (route === 'nested' && typeof shape.value(VALUES[0]) !== 'string') continue;
        for (let index = 0; index < positions; index++) {
          it(`${route}: ${shape.name} over piece ${index} of split by "${delimiter}"`, async () => {
            const node = shape.node(piece(delimiter, index));
            const runs: Run[] = [];
            for (const value of VALUES) {
              const result = await run(route, value, node);
              const text = value.split(delimiter)[index]!;
              const expected = route === 'conditions' ? false : shape.value(text);
              if (expected !== undefined) {
                expect(result.error, result.error).toBeUndefined();
                expect(result.value).toEqual(expected);
              }
              expect(
                [...result.lines, result.error ?? ''].some((line) => line.includes(shape.prefix)),
                result.lines.join('\n')
              ).toBe(true);
              runs.push(result);
            }
            expect(runs[1]!.lines).toEqual(runs[0]!.lines);
            expect(runs[1]!.error).toEqual(runs[0]!.error);
          });
        }
      }
    }
  }

  it('control: a public parameter cut the same way does print its pieces', async () => {
    const node = piece('', 0);
    const runs: string[][] = [];
    for (const value of VALUES) {
      lines.length = 0;
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      const tpl = template(value);
      (tpl.Parameters!['S'] as unknown as Record<string, unknown>)['NoEcho'] = false;
      await resolver.resolve(node, {
        template: tpl,
        resources: {},
        parameters: { S: value },
        recordedSecretValues: new Map(),
      } as never);
      runs.push([...lines]);
    }
    expect(runs[1]).not.toEqual(runs[0]);
    expect(runs[0]!.join('\n')).toContain('resolved to "Q"');
  });
});
