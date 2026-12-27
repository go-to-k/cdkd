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
const pin = vi.hoisted(() => ({ value: '', zones: false }));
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
  const make = (region: string): Record<string, unknown> => {
    const clients: Record<string, unknown> = {
      sts: { send: async () => ({ Account: '123456789012' }) },
      ssm: {
        send: async () => ({ Parameter: { Value: pin.value, Type: 'SecureString' } }),
      },
      ec2: {
        send: vi.fn(async () => {
          if (pin.zones) {
            return { AvailabilityZones: [{ ZoneName: `${region}a`, ZoneType: 'availability-zone' }] };
          }
          const e = new Error('You are not authorized to perform this operation.');
          e.name = 'UnauthorizedOperation';
          throw e;
        }),
      },
    };
    clients['withRegion'] = (target: string) => make(target);
    return clients;
  };
  return { getAwsClients: () => make('us-east-1') };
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
const { subFloorDisplayTainted } = await import(
  '../../../src/deployment/deploy-engine/sub-floor-display.js'
);
const { markCutSecretParameter } = await import(
  '../../../src/deployment/secret-redaction/nested-stack/parameter-tables.js'
);
const { cutParametersInScope, handedOnCutParameters, inOuterCutScope, withCutParameters } =
  await import('../../../src/deployment/secret-redaction/cut-parameter-scope.js');
const { displayTaintedNames } = await import(
  '../../../src/deployment/intrinsic-resolver/display-taint.js'
);

/** Pairs of the same length and `-` position, no character shared within a pair. */
const VALUE_PAIRS: Record<string, readonly [string, string]> = {
  mixed: ['Q7-Z9', 'K3-X5'],
  short: ['Q-7', 'K-3'],
  digits: ['17-39', '24-58'],
};
/** `[]` stringifies to `""` in the resolver. */
const DELIMITERS: readonly unknown[] = ['', '-', []];

const ref = { Ref: 'S' };
const piece = (delimiter: unknown, index: number) => ({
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
    name: 'Cidr of a block built from a piece',
    prefix: 'Resolving Fn::Cidr:',
    node: (p) => ({ 'Fn::Cidr': [{ 'Fn::Sub': ['10.${V}.0.0/16', { V: p }] }, 1, 8] }),
    value: (t) => (/^[0-9]{1,2}$/.test(t) ? [`10.${t}.0.0/24`] : undefined),
    conditions: false,
  },
  {
    name: 'List of pieces',
    prefix: 'Resolved Fn::Select:',
    node: (p) => [p, 'a'],
    value: (t) => [t, 'a'],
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
    for (const p of value.split(String(delimiter))) keys[p] = { k: 'mapped' };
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
  Parameters: { P: { Type: 'String' }, G: { Type: 'String' }, H: { Type: 'String' } },
  Resources: {},
} as unknown as CloudFormationTemplate;
const READS = (name: string) => [
  { Ref: name },
  { 'Fn::Join': ['+', [{ Ref: name }, 'c']] },
  { 'Fn::Sub': `\${${name}}+d` },
];
/** How the child hands its `P` on to the grandchild's `G`. */
const HAND_ONS = [{ Ref: 'P' }, { 'Fn::Sub': '${P}' }, { 'Fn::Join': ['', [{ Ref: 'P' }, 'g']] }];

/** A child receives a string; one of digits binds as a coerced `Number`. */
const bound = (handed: unknown): unknown => {
  const text = Array.isArray(handed) ? handed.join(',') : String(handed);
  return /^[0-9]+$/.test(text) ? Number(text) : text;
};

/**
 * Parent -> child `P` -> grandchild `G`, each child engine handed `inheritedSecrets` only when
 * `carriesInheritedRedaction` holds, and run under its row's cut names, as `child-deploy.ts` does.
 * The child's row reads no secret of its own, so the grandchild gets no bag (go-to-k/cdkd#9418).
 */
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
  const engine = (inherited: Map<string, string>, parameters: Record<string, unknown>) => {
    const bag = new Map<string, string>();
    const passed = carriesInheritedRedaction(inherited);
    if (passed) inheritNestedStackParameterAssociations(bag, inherited);
    return {
      template: CHILD,
      resources: {},
      parameters,
      ...(passed && { inheritedSecrets: inherited }),
      recordedSecretValues: bag,
    };
  };
  await withCutParameters(handedOnCutParameters(parentBag), async () => {
    const child = engine(parentBag, { P: bound(handed), G: 'x' });
    for (const read of READS('P')) await resolver.resolve(read, child as never);
    for (const handOn of HAND_ONS) {
      const source = { Parameters: { G: handOn } };
      const resource = engine(parentBag, child.parameters);
      const resolved = (await resolver.resolve(source, resource as never)) as {
        Parameters: { G: unknown };
      };
      recordNestedStackParameterExpressions(resource.recordedSecretValues, STACK, resolved, source);
      const rowBag = resource.recordedSecretValues;
      await withCutParameters(handedOnCutParameters(rowBag), async () => {
        const grandchild = engine(rowBag, { P: 'x', G: bound(resolved.Parameters.G) });
        for (const read of READS('G')) await resolver.resolve(read, grandchild as never);
        // One hop further: this row's bag inherits no mark, so only the scope names G as cut.
        const onward = { Parameters: { H: { Ref: 'G' } } };
        const row = engine(rowBag, grandchild.parameters);
        const handedH = (await resolver.resolve(onward, row as never)) as {
          Parameters: { H: unknown };
        };
        recordNestedStackParameterExpressions(row.recordedSecretValues, STACK, handedH, onward);
        await withCutParameters(handedOnCutParameters(row.recordedSecretValues), async () => {
          const greatGrandchild = engine(row.recordedSecretValues, {
            H: bound(handedH.Parameters.H),
          });
          for (const read of READS('H')) await resolver.resolve(read, greatGrandchild as never);
        });
      });
    }
  });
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
  for (const [pairName, values] of Object.entries(VALUE_PAIRS)) {
    for (const route of ['conditions', 'property', 'nested'] as const) {
      for (const delimiter of DELIMITERS) {
        const positions = values[0].split(String(delimiter)).length;
        for (const shape of SHAPES) {
          if (route === 'conditions' && shape.conditions === false) continue;
          if (route === 'nested' && shape.value(values[0]) === undefined) continue;
          for (let index = 0; index < positions; index++) {
            it(`${pairName} ${route}: ${shape.name} over piece ${index} of split by ${JSON.stringify(delimiter)}`, async () => {
              const node = shape.node(piece(delimiter, index));
              const runs: Run[] = [];
              for (const value of values) {
                const result = await run(route, value, node);
                const text = value.split(String(delimiter))[index]!;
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
  }

  it('control: a public parameter cut the same way does print its pieces', async () => {
    const node = piece('', 0);
    const runs: string[][] = [];
    for (const value of VALUE_PAIRS['mixed']!) {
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

  it('a legacy stack id select over a cut index prints no piece in its warning', async () => {
    const node = {
      'Fn::Select': [piece('', 0), { 'Fn::Split': [',', { Ref: 'AWS::StackId' }] }],
    };
    const runs: string[][] = [];
    for (const value of VALUE_PAIRS['digits']!) {
      const result = await run('property', value, node);
      expect(result.lines.some((line) => line.includes('out of bounds'))).toBe(true);
      runs.push(result.lines);
    }
    expect(runs[1]).toEqual(runs[0]);
  });

  it('a non-empty cut that only a twin knows is secret taints the frames around it', async () => {
    // A short secret reference: no needle sees it, only the position twin of its resolution.
    const node = {
      'Fn::Cidr': [
        {
          'Fn::Sub': [
            '10.${V}.0.0/16',
            { V: { 'Fn::Select': [1, { 'Fn::Split': ['-', 'p-{{resolve:ssm-secure:/b}}'] }] } },
          ],
        },
        1,
        8,
      ],
    };
    const runs: Run[] = [];
    for (const value of ['17', '24']) {
      pin.value = value;
      const result = await run('property', 'unused', node);
      expect(result.value).toEqual([`10.${value}.0.0/24`]);
      runs.push(result);
    }
    expect(runs[1]!.lines).toEqual(runs[0]!.lines);
  });

  for (const [delimiter, index] of [
    ['-', 1],
    ['', 2],
  ] as const) {
    it(`a short secret cut out of a longer text by ${JSON.stringify(delimiter)} is masked in the child`, async () => {
      const node = {
        'Fn::Select': [index, { 'Fn::Split': [delimiter, { 'Fn::Join': ['', ['p-', ref, '-z']] }] }],
      };
      const runs: Run[] = [];
      for (const value of VALUE_PAIRS['short']!) {
        const result = await run('nested', value, node);
        expect(result.value).toBe(value[0]);
        runs.push(result);
      }
      expect(runs[1]!.lines).toEqual(runs[0]!.lines);
    });
  }

  it('a non-empty cut that only a twin knows is secret marks the nested parameter it feeds', async () => {
    const node = { 'Fn::Select': [1, { 'Fn::Split': ['-', 'p-{{resolve:ssm-secure:/b}}'] }] };
    const runs: Run[] = [];
    for (const value of ['17', '24']) {
      pin.value = value;
      const result = await run('nested', 'unused', node);
      expect(result.value).toBe(value);
      expect(result.lines.some((line) => line.includes('Resolved Ref to parameter: P'))).toBe(true);
      runs.push(result);
    }
    expect(runs[1]!.lines).toEqual(runs[0]!.lines);
  });

  it('GetAZs zones that spell a region built from a short secret are masked', async () => {
    pin.zones = true;
    try {
      // A whole region is above the floor, so only a short secret inside one escapes the scan;
      // a short reference has no name taint, only its position twin.
      const node = { 'Fn::GetAZs': 'us-east-{{resolve:ssm-secure:/b}}' };
      const runs: Run[] = [];
      // Neither is the resolver's own region, so both build a region-scoped client.
      for (const value of ['2', '3']) {
        pin.value = value;
        const result = await run('property', 'unused', node);
        expect(result.value).toEqual([`us-east-${value}a`]);
        expect(result.lines.some((line) => line.startsWith('Resolved Fn::GetAZs:'))).toBe(true);
        runs.push(result);
      }
      expect(runs[1]!.lines).toEqual(runs[0]!.lines);
    } finally {
      pin.zones = false;
    }
  });

  it('GetAZs zones of a public region print in the clear', async () => {
    pin.zones = true;
    try {
      const result = await run('property', 'unused', { 'Fn::GetAZs': 'us-east-2' });
      expect(result.value).toEqual(['us-east-2a']);
      expect(result.lines).toContain('Resolved Fn::GetAZs: us-east-2 resolved to ["us-east-2a"]');
    } finally {
      pin.zones = false;
    }
  });

  it('a cut mark alone hands no bag on, so persisted state is unchanged', () => {
    const bag = new Map<string, string>();
    markCutSecretParameter(bag, 'P');
    expect(carriesInheritedRedaction(bag)).toBe(false);
  });

  it("the deploy change preview masks a child parameter its parent marked cut", () => {
    const inherited = new Map<string, string>();
    markCutSecretParameter(inherited, 'P');
    expect(subFloorDisplayTainted(CHILD, { P: 'Q', G: 'x' }, inherited)).toEqual(new Set(['P']));
    expect(subFloorDisplayTainted(CHILD, { P: 'Q', G: 'x' }, new Map())).toEqual(new Set());
  });

  it('the deploy change preview masks a parameter its stack runs under as cut, with no bag', () => {
    expect(
      withCutParameters(new Set(['G']), () =>
        subFloorDisplayTainted(CHILD, { P: 'Q', G: 'x' }, undefined)
      )
    ).toEqual(new Set(['G']));
    expect(subFloorDisplayTainted(CHILD, { P: 'Q', G: 'x' }, undefined)).toEqual(new Set());
  });

  it("a child's callback into its parent's stack resolves under the parent's cut names", () => {
    const callback = withCutParameters(new Set(['P']), () =>
      inOuterCutScope(() => [...cutParametersInScope()])
    );
    expect(withCutParameters(new Set(['G']), callback)).toEqual(['P']);
  });

  it("one context's tainted names follow the cut scope it is read under", () => {
    const context = { template: CHILD, resources: {}, parameters: { P: 'Q', G: 'x' } } as never;
    expect(withCutParameters(new Set(['G']), () => [...displayTaintedNames(context)])).not.toContain(
      'P'
    );
    expect(withCutParameters(new Set(['P']), () => [...displayTaintedNames(context)])).toContain(
      'P'
    );
  });
});
