/**
 * A result an intrinsic computes or looks up from a masked operand prints none
 * of it, in its own line, its refusal, or any enclosing intrinsic's line.
 *
 * Generated over lookup / compute shapes x enclosing consumers x routes x piece positions. The
 * masked operand is a piece a non-empty `Fn::Split` cut from a `NoEcho` value, or a whole long
 * `NoEcho` value. Each case resolves with two values of the same shape and asserts every log line
 * and error message is identical across the two, while the resolved value is the real one.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const lines = vi.hoisted(() => [] as string[]);
/** An entry unrelated to its key's text, so no needle or twin of the key can match it. */
const tag = vi.hoisted(
  () =>
    (text: string): string =>
      `q${[...text].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 1_000_003, 7).toString(36)}`
);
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
      ec2: {
        send: vi.fn(async () => ({
          AvailabilityZones: [{ ZoneName: `zone-${tag(region)}`, ZoneType: 'availability-zone' }],
        })),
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
const { cachedAvailabilityZones } = await import(
  '../../../src/deployment/intrinsic-resolver/support.js'
);
const { recordNestedStackParameterExpressions } = await import(
  '../../../src/deployment/secret-redaction/nested-stack/record-parameter-expressions.js'
);
const { inheritNestedStackParameterAssociations, carriesInheritedRedaction } = await import(
  '../../../src/deployment/secret-redaction/nested-stack/inherited-parameters.js'
);

type Source = 'piece' | 'whole';

interface Operand {
  readonly name: string;
  readonly delimiter: string;
  /** Two values of the same shape; every piece differs between them. */
  readonly values: readonly [string, string];
  readonly source: Source;
}

/** The parameter the operand reads: `S` (cut), `L` (a long value read whole). */
const OPERANDS: readonly Operand[] = [
  { name: 'digits by -', delimiter: '-', values: ['17-12', '24-19'], source: 'piece' },
  { name: 'long whole', delimiter: '', values: ['17-secret', '24-secret'], source: 'whole' },
];
/** Upper case: the canonical region, and so each zone, matches no needle or twin. */
const REGION_OPERAND: Operand = {
  name: 'regions by |',
  delimiter: '|',
  values: ['AP-SOUTH-1|EU-WEST-3', 'EU-WEST-3|AP-SOUTH-1'],
  source: 'piece',
};

/** 4 characters, so not a short NoEcho value: a region spelled from a piece has only its twin. */
const DIGIT_OPERAND: Operand = {
  name: 'region digits by -',
  delimiter: '-',
  values: ['3-12', '4-21'],
  source: 'piece',
};

/** `Number()` drops the leading zero, and with it the twin. */
const PADDED_OPERAND: Operand = {
  name: 'zero-padded digits by -',
  delimiter: '-',
  values: ['07-12', '09-16'],
  source: 'piece',
};

const LIST = Array.from({ length: 60 }, (_, i) => `item${i}`);

interface Lookup {
  readonly name: string;
  /** The line the shape's own intrinsic logs, or its refusal holds. */
  readonly prefix: string;
  readonly node: (p: unknown) => unknown;
  /** The real result over the operand's text; `undefined` when it refuses. */
  readonly value: (text: string) => unknown;
  readonly operands?: readonly Operand[];
  /** CloudFormation refuses it in `Conditions`. */
  readonly conditions?: false;
}

const LOOKUPS: readonly Lookup[] = [
  {
    name: 'FindInMap top key',
    prefix: 'Resolved Fn::FindInMap:',
    node: (p) => ({ 'Fn::FindInMap': ['M', p, 'k'] }),
    value: (t) => `v${tag(t)}`,
  },
  {
    name: 'FindInMap second key',
    prefix: 'Resolved Fn::FindInMap:',
    node: (p) => ({ 'Fn::FindInMap': ['N', 'top', p] }),
    value: (t) => `w${tag(t)}`,
  },
  {
    name: 'FindInMap map name',
    prefix: 'Resolved Fn::FindInMap:',
    node: (p) => ({ 'Fn::FindInMap': [p, 'top', 'k'] }),
    value: (t) => `m${tag(t)}`,
  },
  {
    name: 'FindInMap default chosen by a missing key',
    prefix: 'Resolved Fn::FindInMap:',
    node: (p) => ({ 'Fn::FindInMap': ['D', p, 'k', { DefaultValue: 'dflt' }] }),
    value: (t) => (t === '17' || t === '12' || t === '17-secret' ? `d${tag(t)}` : 'dflt'),
  },
  {
    name: 'FindInMap refusal over a list key',
    prefix: 'Fn::FindInMap: top-level key',
    node: (p) => ({ 'Fn::FindInMap': ['M', [p, p], 'k'] }),
    value: () => undefined,
  },
  {
    name: 'Select index',
    prefix: 'Resolved Fn::Select:',
    node: (p) => ({ 'Fn::Select': [p, LIST] }),
    value: (t) => (/^[0-9]+$/.test(t) ? `item${t}` : undefined),
    operands: [OPERANDS[0]!],
  },
  {
    name: 'Cidr count',
    prefix: 'Fn::Cidr result:',
    node: (p) => ({ 'Fn::Select': [0, { 'Fn::Cidr': ['10.0.0.0/8', p, 4] }] }),
    value: () => '10.0.0.0/28',
    operands: [OPERANDS[0]!, PADDED_OPERAND],
  },
  {
    name: 'Cidr cidrBits',
    prefix: 'Fn::Cidr result:',
    node: (p) => ({ 'Fn::Select': [0, { 'Fn::Cidr': ['10.0.0.0/8', 1, p] }] }),
    value: (t) => `10.0.0.0/${32 - Number(t)}`,
    operands: [OPERANDS[0]!, PADDED_OPERAND],
  },
  {
    name: 'Cidr over a block built from the operand',
    prefix: 'Fn::Cidr result:',
    node: (p) => ({
      'Fn::Select': [0, { 'Fn::Cidr': [{ 'Fn::Sub': ['10.${V}.0.0/16', { V: p }] }, 1, 8] }],
    }),
    value: (t) => `10.${t}.0.0/24`,
    operands: [OPERANDS[0]!],
  },
  {
    name: 'GetAZs over a region operand',
    prefix: 'Fn::GetAZs',
    node: (p) => ({ 'Fn::Select': [0, { 'Fn::GetAZs': p }] }),
    value: (t) => `zone-${tag(t.toLowerCase())}`,
    operands: [REGION_OPERAND],
    conditions: false,
  },
  {
    name: 'GetAZs over a region spelled from the operand',
    prefix: 'Fn::GetAZs',
    node: (p) => ({ 'Fn::Select': [0, { 'Fn::GetAZs': { 'Fn::Sub': ['ap-south-${V}', { V: p }] } }] }),
    value: (t) => `zone-${tag(`ap-south-${t}`)}`,
    operands: [DIGIT_OPERAND],
    conditions: false,
  },
  {
    name: 'Select refusing an index that is no integer',
    prefix: 'Fn::Select: the index',
    node: (p) => ({ 'Fn::Select': [p, LIST] }),
    value: () => undefined,
    operands: [OPERANDS[1]!],
    conditions: false,
  },
  {
    name: 'Select refusing a Cidr list as its index',
    prefix: 'Fn::Select: the index',
    node: (p) => ({ 'Fn::Select': [{ 'Fn::Cidr': ['10.0.0.0/8', p, 4] }, LIST] }),
    value: () => undefined,
    operands: [OPERANDS[0]!, PADDED_OPERAND],
    conditions: false,
  },
  {
    name: 'Split refusing a Cidr list',
    prefix: 'Fn::Split: the value to split',
    node: (p) => ({ 'Fn::Split': ['-', { 'Fn::Cidr': ['10.0.0.0/8', p, 4] }] }),
    value: () => undefined,
    operands: [OPERANDS[0]!, PADDED_OPERAND],
    conditions: false,
  },
  {
    name: 'Sub refusing a Cidr list',
    prefix: 'Fn::Sub:',
    node: (p) => ({ 'Fn::Sub': ['${X}', { X: { 'Fn::Cidr': ['10.0.0.0/8', p, 4] } }] }),
    value: () => undefined,
    operands: [OPERANDS[0]!, PADDED_OPERAND],
    conditions: false,
  },
  {
    name: 'Select out of bounds over a Cidr list counted by the operand',
    prefix: 'Fn::Select: the index',
    node: (p) => ({ 'Fn::Select': [40, { 'Fn::Cidr': ['10.0.0.0/8', p, 4] }] }),
    value: () => undefined,
    operands: [OPERANDS[0]!, PADDED_OPERAND],
    conditions: false,
  },
];

/** Consumers around the lookup's result: none, and the composing intrinsics that keep twins. */
const CONSUMERS: ReadonlyArray<{
  readonly name: string;
  readonly node: (inner: unknown) => unknown;
  readonly value: (inner: unknown) => unknown;
}> = [
  { name: 'bare', node: (inner) => inner, value: (inner) => inner },
  {
    name: 'Join',
    node: (inner) => ({ 'Fn::Join': ['+', [inner, 'a']] }),
    value: (inner) => `${String(inner)}+a`,
  },
  {
    name: 'Sub',
    node: (inner) => ({ 'Fn::Sub': ['${X}+s', { X: inner }] }),
    value: (inner) => `${String(inner)}+s`,
  },
  {
    name: 'Select over a list',
    node: (inner) => ({ 'Fn::Select': [1, ['z', inner]] }),
    value: (inner) => inner,
  },
  {
    name: 'Equals',
    node: (inner) => ({ 'Fn::Equals': [inner, 'zz'] }),
    value: () => false,
  },
];

function operandNode(operand: Operand, index: number): unknown {
  if (operand.source === 'whole') return { Ref: 'L' };
  return { 'Fn::Select': [index, { 'Fn::Split': [operand.delimiter, { Ref: 'S' }] }] };
}

function textsOf(operand: Operand, value: string): string[] {
  return operand.source === 'whole' ? [value] : value.split(operand.delimiter);
}

/** The same template for both values of a pair: every candidate key maps. */
function template(conditions?: Record<string, unknown>): CloudFormationTemplate {
  const texts = new Set<string>();
  for (const operand of [...OPERANDS, REGION_OPERAND, DIGIT_OPERAND, PADDED_OPERAND]) {
    for (const value of operand.values) for (const text of textsOf(operand, value)) texts.add(text);
  }
  const m: Record<string, { k: string }> = {};
  const n: Record<string, string> = {};
  const d: Record<string, { k: string }> = {};
  const byName: Record<string, unknown> = {};
  texts.add('public');
  for (const text of texts) {
    m[text] = { k: `v${tag(text)}` };
    n[text] = `w${tag(text)}`;
    byName[text] = { top: { k: `m${tag(text)}` } };
  }
  // Only the first value of each pair holds a `D` key, so the default answers the second.
  for (const text of ['17', '12', '17-secret']) d[text] = { k: `d${tag(text)}` };
  return {
    Parameters: {
      S: { Type: 'String', NoEcho: true },
      L: { Type: 'String', NoEcho: true },
      P: { Type: 'String' },
    },
    Mappings: { ...byName, M: m, N: { top: n }, D: d },
    ...(conditions && { Conditions: conditions }),
    Resources: {},
  } as unknown as CloudFormationTemplate;
}

type Route = 'property' | 'conditions' | 'nested';

interface Run {
  readonly lines: string[];
  readonly value?: unknown;
  readonly error?: string;
}

const STACK = 'AWS::CloudFormation::Stack';
const CHILD = {
  Parameters: { Q: { Type: 'String' } },
  Resources: {},
} as unknown as CloudFormationTemplate;

async function run(route: Route, value: string, node: unknown): Promise<Run> {
  lines.length = 0;
  resetAccountInfoCache();
  cachedAvailabilityZones.clear();
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const parameters = { S: value, L: value, P: 'public' };
  try {
    if (route === 'conditions') {
      const verdicts = await resolver.evaluateConditions({
        template: template({ C: { 'Fn::Equals': [node, 'zz'] } }),
        resources: {},
        parameters,
      } as never);
      return { lines: [...lines], value: verdicts['C'] };
    }
    const bag = new Map<string, string>();
    const resolved = await resolver.resolve(node, {
      template: template(),
      resources: {},
      parameters,
      recordedSecretValues: bag,
    } as never);
    if (route === 'nested') {
      recordNestedStackParameterExpressions(
        bag,
        STACK,
        { Parameters: { Q: resolved } },
        { Parameters: { Q: node } }
      );
      const childBag = new Map<string, string>();
      const passed = carriesInheritedRedaction(bag);
      if (passed) inheritNestedStackParameterAssociations(childBag, bag);
      await resolver.resolve({ Ref: 'Q' }, {
        template: CHILD,
        resources: {},
        parameters: { Q: resolved },
        ...(passed && { inheritedSecrets: bag }),
        recordedSecretValues: childBag,
      } as never);
    }
    return { lines: [...lines], value: resolved };
  } catch (error) {
    return { lines: [...lines], error: error instanceof Error ? error.message : String(error) };
  }
}

describe('a result computed or looked up from a masked operand prints none of it (#9419)', () => {
  for (const lookup of LOOKUPS) {
    for (const operand of lookup.operands ?? OPERANDS) {
      const positions = operand.source === 'whole' ? 1 : 2;
      for (const consumer of CONSUMERS) {
        for (const route of ['property', 'conditions', 'nested'] as const) {
          if (route === 'conditions' && (consumer.name === 'Equals' || lookup.conditions === false)) {
            continue;
          }
          for (let index = 0; index < positions; index++) {
            it(`${operand.name} ${route}: ${consumer.name} around ${lookup.name}, piece ${index}`, async () => {
              const node = consumer.node(lookup.node(operandNode(operand, index)));
              const runs: Run[] = [];
              for (const value of operand.values) {
                const result = await run(route, value, node);
                const inner = lookup.value(textsOf(operand, value)[index]!);
                if (inner !== undefined) {
                  expect(result.error, result.error).toBeUndefined();
                  if (route === 'conditions') expect(result.value).toBe(false);
                  else expect(result.value).toEqual(consumer.value(inner));
                } else if (route !== 'conditions') {
                  expect(result.error).toBeDefined();
                }
                expect(
                  [...result.lines, result.error ?? ''].some((line) => line.includes(lookup.prefix)),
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

  it('control: a public operand prints the lookup and its consumer', async () => {
    const result = await run('property', '17-12', {
      'Fn::Join': ['+', [{ 'Fn::FindInMap': ['M', { Ref: 'P' }, 'k'] }, 'a']],
    });
    expect(result.error).toBeUndefined();
    expect(result.lines.join('\n')).toContain(`Resolved Fn::Join: v${tag('public')}+a`);
  });

  it('a lookup over a secret masks only its own frame chain, not a sibling lookup', async () => {
    const result = await run('property', '17-12', {
      A: { 'Fn::FindInMap': ['M', operandNode(OPERANDS[0]!, 0), 'k'] },
      B: { 'Fn::Join': ['+', [{ 'Fn::FindInMap': ['N', 'top', '12'] }, 'b']] },
    });
    expect(result.value).toEqual({ A: `v${tag('17')}`, B: `w${tag('12')}+b` });
    const text = result.lines.join('\n');
    expect(text).not.toContain(tag('17'));
    expect(text).toContain(`Resolved Fn::Join: w${tag('12')}+b`);
  });

  it('a literal operand equal to a cut piece taints nothing around it', async () => {
    const result = await run('property', '17-12', {
      A: operandNode(OPERANDS[0]!, 0),
      B: { 'Fn::Join': ['+', [{ 'Fn::Select': [17, LIST] }, 'b']] },
    });
    expect(result.value).toEqual({ A: '17', B: 'item17+b' });
    expect(result.lines.join('\n')).toContain('Resolved Fn::Join: item17+b');
  });

  it('a masked Select index leaves the lines of the list it picks from readable', async () => {
    const list = [{ 'Fn::Join': ['-', ['x', { Ref: 'P' }]] }, ...LIST.slice(1)];
    const result = await run('property', '17-12', {
      'Fn::Select': [operandNode(OPERANDS[0]!, 0), list],
    });
    expect(result.value).toBe('item17');
    const text = result.lines.join('\n');
    expect(text).toContain('Resolved Fn::Join: x-public');
    expect(text).not.toContain('item17');
  });

  const resolveOnce = async (
    node: unknown,
    parameters: Record<string, string>,
    mappings: Record<string, unknown>,
    bag: boolean
  ): Promise<Run> => {
    lines.length = 0;
    resetAccountInfoCache();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const value = await resolver.resolve(node, {
      template: {
        Parameters: {
          S: { Type: 'String', NoEcho: true },
          L: { Type: 'String', NoEcho: true },
        },
        Mappings: mappings,
        Resources: {},
      } as unknown as CloudFormationTemplate,
      resources: {},
      parameters,
      ...(bag && { recordedSecretValues: new Map() }),
    } as never);
    return { lines: [...lines], value };
  };

  it('a FindInMap default of AWS::NoValue drops the property', async () => {
    const result = await resolveOnce(
      {
        A: { 'Fn::FindInMap': ['D', 'absent', 'k', { DefaultValue: { Ref: 'AWS::NoValue' } }] },
        B: 'kept',
      },
      { S: 'x', L: 'x' },
      { D: { present: { k: 'v' } } },
      true
    );
    expect(result.value).toEqual({ B: 'kept' });
    expect(result.lines).toContain('Resolved Fn::FindInMap: D.absent.k resolved to {"Ref":"AWS::NoValue"}');
  });

  it('a FindInMap default read from a NoEcho value prints masked with no secret bag', async () => {
    const result = await resolveOnce(
      { 'Fn::FindInMap': ['D', 'absent', 'k', { DefaultValue: { Ref: 'L' } }] },
      { S: 'x', L: 'default-secret-text' },
      { D: { present: { k: 'v' } } },
      false
    );
    expect(result.value).toBe('default-secret-text');
    expect(result.lines.join('\n')).not.toContain('default-secret-text');
  });

  it('a piece spelled as the mask text still taints its lookup', async () => {
    const node = {
      'Fn::FindInMap': ['M', { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: 'S' }] }] }, 'k'],
    };
    const mappings = { M: { '***': { k: tag('mask') }, abc: { k: tag('abc') } } };
    const a = await resolveOnce(node, { S: '***-foo', L: 'x' }, mappings, true);
    const b = await resolveOnce(node, { S: 'abc-foo', L: 'x' }, mappings, true);
    expect(a.value).toBe(tag('mask'));
    expect(b.value).toBe(tag('abc'));
    expect(b.lines).toEqual(a.lines);
  });

  for (const [name, childNode, prefix] of [
    [
      'a Select index out of bounds',
      { 'Fn::Select': [{ Ref: 'Q' }, ['a', 'b']] },
      'Fn::Select: the index',
    ],
    [
      'a missing mapping named from it',
      { 'Fn::FindInMap': [{ 'Fn::Sub': 'Map${Q}' }, 'top', 'k'] },
      'Fn::FindInMap: mapping',
    ],
  ] as const) {
    it(`a child refusing ${name} over a parameter its parent fed a NoEcho value prints none of it`, async () => {
      const messages: string[] = [];
      for (const secret of ['42', '57']) {
        lines.length = 0;
        resetAccountInfoCache();
        const resolver = new IntrinsicFunctionResolver('us-east-1');
        const parentBag = new Map<string, string>();
        const source = { Ref: 'S' };
        const handed = await resolver.resolve(source, {
          template: template(),
          resources: {},
          parameters: { S: secret, L: 'x', P: 'public' },
          recordedSecretValues: parentBag,
        } as never);
        recordNestedStackParameterExpressions(
          parentBag,
          STACK,
          { Parameters: { Q: handed } },
          { Parameters: { Q: source } }
        );
        const childBag = new Map<string, string>();
        const passed = carriesInheritedRedaction(parentBag);
        if (passed) inheritNestedStackParameterAssociations(childBag, parentBag);
        const error = await resolver
          .resolve(childNode, {
            template: {
              Parameters: { Q: { Type: 'Number' } },
              Mappings: { Other: { top: { k: 'v' } } },
              Resources: {},
            },
            resources: {},
            parameters: { Q: Number(handed) },
            ...(passed && { inheritedSecrets: parentBag }),
            recordedSecretValues: childBag,
          } as never)
          .then(
            () => '',
            (e: unknown) => (e instanceof Error ? e.message : String(e))
          );
        expect(error).toContain(prefix);
        messages.push([...lines, error].join('\n'));
      }
      expect(messages[1]).toBe(messages[0]);
    });
  }
});
