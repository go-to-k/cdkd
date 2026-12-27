/** In Conditions every intrinsic sees a Number parameter as the text it was given, a secret one without recording it. */
import { describe, expect, it, vi } from 'vite-plus/test';

const lines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]): void => void lines.push(args.map(String).join(' '));
  const fns = { debug: log, info: log, warn: log, error: log, setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { isMaskOnlyPlaintext } from '../../../src/deployment/secret-redaction/mask-only.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import type { ResolverContext } from '../../../src/deployment/intrinsic-resolver/context.js';
import { SelectIndexRefusalError } from '../../../src/utils/error-handler.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

interface Kind {
  readonly name: string;
  readonly type: 'Number' | 'List<Number>';
  readonly noEcho: boolean;
  readonly given: string;
}

const KINDS: readonly Kind[] = [
  { name: 'Pad', type: 'Number', noEcho: false, given: '01' },
  { name: 'PadMore', type: 'Number', noEcho: false, given: '007' },
  { name: 'OnePoint', type: 'Number', noEcho: false, given: '1.0' },
  { name: 'PadList', type: 'List<Number>', noEcho: false, given: '01, 2' },
  { name: 'SecretZero', type: 'Number', noEcho: true, given: '0' },
  { name: 'SecretPad', type: 'Number', noEcho: true, given: '007' },
  { name: 'SecretFrac', type: 'Number', noEcho: true, given: '4.50' },
  { name: 'SecretList', type: 'List<Number>', noEcho: true, given: '06, 8.25' },
];

function texts(kind: Kind): { text: string[]; canonical: string[] } {
  const text = kind.given.split(',').map((item) => item.trim());
  return { text, canonical: text.map((item) => String(Number(item))) };
}

/** [name, operand over a scalar node, what it yields from a text; undefined: refuses a number]. */
type Builder = readonly [string, (node: unknown, name: string) => unknown, (t: string) => string, boolean];

const BUILDERS: readonly Builder[] = [
  ['Fn::Join', (n) => ({ 'Fn::Join': ['', ['<', n, '>']] }), (t) => `<${t}>`, true],
  ['Fn::Sub variable map', (n) => ({ 'Fn::Sub': ['<${X}>', { X: n }] }), (t) => `<${t}>`, true],
  ['Fn::FindInMap key', (n, name) => ({ 'Fn::FindInMap': [`M${name}`, n, 'K'] }), (t) => `text:${t}`, true],
  ['Fn::Select over a literal list', (n) => ({ 'Fn::Select': [0, [n, 'x']] }), (t) => t, true],
  ['Fn::Split then Fn::Join', (n) => ({ 'Fn::Join': ['|', { 'Fn::Split': ['.', n] }] }), (t) => t.split('.').join('|'), false],
  ['Fn::Base64', (n) => ({ 'Fn::Base64': n }), (t) => Buffer.from(t).toString('base64'), false],
];

function scalarNodes(kind: Kind): Array<readonly [string, unknown, number]> {
  if (kind.type === 'Number') return [['Ref', { Ref: kind.name }, 0]];
  return [
    ['member 0', { 'Fn::Select': [0, { Ref: kind.name }] }, 0],
    ['member 1', { 'Fn::Select': [1, { Ref: kind.name }] }, 1],
  ];
}

interface Case {
  readonly label: string;
  readonly operand: unknown;
  /** The text CloudFormation compares, and the one cdkd's bound number yields. */
  readonly text: string;
  readonly bound: string | undefined;
  readonly noEcho: boolean;
}

function cases(): Case[] {
  const out: Case[] = [];
  for (const kind of KINDS) {
    const { text, canonical } = texts(kind);
    for (const [nodeName, node, at] of scalarNodes(kind)) {
      for (const [builderName, build, yields, takesNumber] of BUILDERS) {
        out.push({
          label: `${builderName} over ${kind.name} ${nodeName}`,
          operand: build(node, kind.name),
          text: yields(text[at]!),
          bound: takesNumber ? yields(canonical[at]!) : undefined,
          noEcho: kind.noEcho,
        });
      }
    }
    if (kind.type === 'Number') {
      out.push({
        label: `Fn::Sub \${} over ${kind.name}`,
        operand: { 'Fn::Sub': `<\${${kind.name}}>` },
        text: `<${text[0]}>`,
        bound: `<${canonical[0]}>`,
        noEcho: kind.noEcho,
      });
    } else {
      out.push({
        label: `Fn::Join over the whole ${kind.name}`,
        operand: { 'Fn::Join': [',', { Ref: kind.name }] },
        text: text.join(','),
        bound: canonical.join(','),
        noEcho: kind.noEcho,
      });
    }
  }
  return out;
}

function template(conditions: Record<string, unknown>): CloudFormationTemplate {
  const mappings: Record<string, unknown> = {
  };
  for (const kind of KINDS) {
    const keys: Record<string, unknown> = {};
    const { text, canonical } = texts(kind);
    for (const [i, t] of text.entries()) {
      keys[canonical[i]!] = { K: `text:${canonical[i]}` };
      keys[t] = { K: `text:${t}` };
    }
    mappings[`M${kind.name}`] = keys;
  }
  return {
    Parameters: Object.fromEntries(
      KINDS.map((kind) => [kind.name, { Type: kind.type, ...(kind.noEcho && { NoEcho: true }) }])
    ),
    Mappings: mappings,
    Conditions: conditions,
  } as unknown as CloudFormationTemplate;
}

const SUPPLIED = Object.fromEntries(KINDS.map((kind) => [kind.name, kind.given]));

async function evaluate(
  conditions: Record<string, unknown>,
  extra: Partial<ResolverContext> = {}
): Promise<{ verdicts: Record<string, boolean>; bag: Map<string, string> }> {
  const t = template(conditions);
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const bag = new Map<string, string>();
  const verdicts = await resolver.evaluateConditions({
    template: t,
    resources: {},
    parameters: await resolver.resolveParameters(t, SUPPLIED),
    suppliedParameterTexts: SUPPLIED,
    stackName: 'TopLevel',
    recordedSecretValues: bag,
    ...extra,
  });
  return { verdicts, bag };
}

describe('text-building intrinsics in Conditions see a Number parameter as given', () => {
  const all = cases();

  it('every builder over every parameter kind', async () => {
    lines.length = 0;
    const conditions: Record<string, unknown> = {};
    for (const [i, c] of all.entries()) {
      conditions[`Text${i}`] = { 'Fn::Equals': [c.operand, c.text] };
      if (c.bound !== undefined && c.bound !== c.text) {
        conditions[`Bound${i}`] = { 'Fn::Equals': [c.operand, c.bound] };
      }
    }
    const { verdicts, bag } = await evaluate(conditions);
    const wrong = all.flatMap((c, i) => {
      const textAnswer = true;
      const boundAnswer = false;
      return [
        ...(verdicts[`Text${i}`] === textAnswer ? [] : [`${c.label}: equal to ${c.text} is not ${textAnswer}`]),
        ...(Object.hasOwn(conditions, `Bound${i}`) && verdicts[`Bound${i}`] !== boundAnswer
          ? [`${c.label}: equal to ${c.bound} is not ${boundAnswer}`]
          : []),
      ];
    });
    expect(wrong).toEqual([]);
    // Floors: each builder holds plain and NoEcho cases whose text and number differ.
    for (const [builderName] of BUILDERS) {
      for (const noEcho of [false, true]) {
        const differing = all.filter(
          (c) => c.label.startsWith(`${builderName} over`) && c.noEcho === noEcho && c.text !== c.bound
        );
        expect(differing.length, `${builderName} noEcho=${noEcho}`).toBeGreaterThanOrEqual(3);
      }
    }

    // No NoEcho text, nor its number or encoding, becomes a persisted-redaction needle.
    const secrets = KINDS.filter((kind) => kind.noEcho).flatMap((kind) => {
      const { text, canonical } = texts(kind);
      return [...text, ...canonical];
    });
    const encoded = secrets.map((plaintext) => Buffer.from(plaintext).toString('base64'));
    for (const plaintext of [...secrets, ...encoded]) {
      expect(bag.has(plaintext) || isMaskOnlyPlaintext(bag, plaintext), plaintext).toBe(false);
    }
    const unrelated = { A: '0', B: '007', C: 'x007y', D: encoded, E: ['06', '8.25', '4.50'] };
    expect(redactSecretsForState(unrelated, bag)).toEqual(unrelated);
    for (const plaintext of ['4.50', '4.5', '06', '8.25', 'NC41MA==', 'PDQuNTA+']) {
      expect(lines.filter((line) => line.includes(plaintext)), plaintext).toEqual([]);
    }
  });
});

describe('an Fn::Select index in a condition', () => {
  const LIST = Array.from({ length: 8 }, (_, i) => `v${i}`);

  it.each([
    ['Pad', 'v1'],
    ['PadMore', 'v7'],
    ['SecretZero', 'v0'],
    ['SecretPad', 'v7'],
  ])('a Ref to %s selects by its integer', async (name, expected) => {
    const { verdicts } = await evaluate({
      C: { 'Fn::Equals': [{ 'Fn::Select': [{ Ref: name }, LIST] }, expected] },
      Member: {
        'Fn::Equals': [{ 'Fn::Select': [{ 'Fn::Select': [0, { Ref: 'PadList' }] }, LIST] }, 'v1'],
      },
    });
    expect(verdicts).toEqual({ C: true, Member: true });
  });

  it('an Fn::Equals inside an index still compares a Number by its text', async () => {
    const t = {
      Parameters: { S: { Type: 'Number', NoEcho: true }, P: { Type: 'Number' } },
      Mappings: { M: { true: { K: '1' }, false: { K: '0' } } },
      Conditions: {
        Secret: {
          'Fn::Equals': [
            { 'Fn::Select': [{ 'Fn::FindInMap': ['M', { 'Fn::Equals': [{ Ref: 'S' }, '01'] }, 'K'] }, ['a', 'b']] },
            'b',
          ],
        },
        Plain: {
          'Fn::Equals': [
            { 'Fn::Select': [{ 'Fn::FindInMap': ['M', { 'Fn::Equals': [{ Ref: 'P' }, '01'] }, 'K'] }, ['a', 'b']] },
            'b',
          ],
        },
      },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const supplied = { S: '01', P: '01' };
    const verdicts = await resolver.evaluateConditions({
      template: t,
      resources: {},
      parameters: await resolver.resolveParameters(t, supplied),
      suppliedParameterTexts: supplied,
      stackName: 'TopLevel',
    });
    expect(verdicts).toEqual({ Secret: true, Plain: true });
  });

  it('an index joined from a Number parameter given 01 reads that text as 1', async () => {
    const { verdicts } = await evaluate({
      Joined: { 'Fn::Equals': [{ 'Fn::Select': [{ 'Fn::Join': ['', [{ Ref: 'Pad' }]] }, LIST] }, 'v1'] },
    });
    expect(verdicts).toEqual({ Joined: true });
  });

  it.each(['0000005', '0000001', '01'])(
    'a NoEcho String index given %j is refused, never logged as its digits',
    async (given) => {
      lines.length = 0;
      const t = {
        Parameters: { S: { Type: 'String', NoEcho: true } },
        Conditions: { C: { 'Fn::Equals': [{ 'Fn::Select': [{ Ref: 'S' }, ['v0', 'v1']] }, 'v1'] } },
      } as unknown as CloudFormationTemplate;
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      const verdicts = await resolver.evaluateConditions({
        template: t,
        resources: {},
        parameters: await resolver.resolveParameters(t, { S: given }),
        recordedSecretValues: new Map(),
      });
      expect(verdicts).toEqual({ C: false });
      const digits = String(Number(given));
      expect(lines.filter((line) => line.includes(given) || new RegExp(`index ${digits}\\b`).test(line))).toEqual([]);
    }
  );

  it('a plain Number parameter given 1.0 fails the evaluation, as CloudFormation refuses it', async () => {
    await expect(
      evaluate({ C: { 'Fn::Equals': [{ 'Fn::Select': [{ Ref: 'OnePoint' }, LIST] }, 'v1'] } })
    ).rejects.toBeInstanceOf(SelectIndexRefusalError);
  });

  it.each([' 1 ', '1.', '1.0'])('a literal index %j fails the evaluation', async (literal) => {
    await expect(
      evaluate({ C: { 'Fn::Equals': [{ 'Fn::Select': [literal, LIST] }, 'v1'] } })
    ).rejects.toBeInstanceOf(SelectIndexRefusalError);
  });

  it('a literal index "+1" selects 1', async () => {
    const { verdicts } = await evaluate({
      C: { 'Fn::Equals': [{ 'Fn::Select': ['+1', LIST] }, 'v1'] },
    });
    expect(verdicts).toEqual({ C: true });
  });

  it('a List<Number> member at a string position given 1.0 fails the evaluation, as CloudFormation refuses it', async () => {
    const t = {
      Parameters: { L: { Type: 'List<Number>' } },
      Conditions: {
        C: { 'Fn::Equals': [{ 'Fn::Select': [{ 'Fn::Select': ['0', { Ref: 'L' }] }, ['a', 'b']] }, 'b'] },
      },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.evaluateConditions({
      template: t,
      resources: {},
      parameters: await resolver.resolveParameters(t, { L: '1.0, 0' }),
      suppliedParameterTexts: { L: '1.0, 0' },
      stackName: 'TopLevel',
      })
    ).rejects.toBeInstanceOf(SelectIndexRefusalError);
  });

  it('a List<Number> member given 1.0 fails the evaluation, as CloudFormation refuses it', async () => {
    const t = {
      Parameters: { L: { Type: 'List<Number>' } },
      Conditions: {
        C: { 'Fn::Equals': [{ 'Fn::Select': [{ 'Fn::Select': [0, { Ref: 'L' }] }, ['a', 'b']] }, 'b'] },
      },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.evaluateConditions({
      template: t,
      resources: {},
      parameters: await resolver.resolveParameters(t, { L: '1.0, 0' }),
      suppliedParameterTexts: { L: '1.0, 0' },
      stackName: 'TopLevel',
      })
    ).rejects.toBeInstanceOf(SelectIndexRefusalError);
  });

  it('the list beside the index keeps its texts', async () => {
    const { verdicts } = await evaluate({
      C: { 'Fn::Equals': [{ 'Fn::Select': [{ Ref: 'Pad' }, { Ref: 'PadList' }] }, '2'] },
      D: { 'Fn::Equals': [{ 'Fn::Select': [{ Ref: 'SecretZero' }, { Ref: 'PadList' }] }, '01'] },
    });
    expect(verdicts).toEqual({ C: true, D: true });
  });

  it('Fn::Cidr counts by a Number parameter given as text', async () => {
    const { verdicts } = await evaluate({
      C: {
        'Fn::Equals': [
          { 'Fn::Join': [',', { 'Fn::Cidr': ['10.0.0.0/16', { Ref: 'Pad' }, { Ref: 'SecretZero' }] }] },
          '10.0.0.0/32',
        ],
      },
    });
    expect(verdicts).toEqual({ C: true });
  });
});

describe('a supplied plain Number parameter of a nested stack compares its text, never logged', () => {
  const C = { Joined: { 'Fn::Equals': [{ 'Fn::Join': ['', ['x', { Ref: 'PadMore' }]] }, 'x007'] } };
  const inheritedSecrets = new Map([['007', '{{resolve:secretsmanager:parent:SecretString}}']]);

  it.each<[string, Partial<ResolverContext>]>([
    ['of a nested record', { stackName: 'Parent~Child' }],
    ['of a stack carrying a parent secret', { inheritedSecrets }],
    ['passed a clean value beside a secret', { inheritedSecrets, passedParameterClasses: new Map([['PadMore', 'clean']]) }],
  ])('%s', async (_label, extra) => {
    lines.length = 0;
    const { verdicts } = await evaluate(C, extra);
    expect(verdicts).toEqual({ Joined: true });
    expect(lines.filter((line) => line.includes('x007'))).toEqual([]);
    expect(lines.filter((line) => line.startsWith('Resolved') && line.includes('007'))).toEqual([]);
  });

  it('its Default is template text, served whatever the parent passed', async () => {
    const t = {
      Parameters: { D: { Type: 'Number', Default: '01234' } },
      Conditions: { J: { 'Fn::Equals': [{ 'Fn::Join': ['', [{ Ref: 'D' }]] }, '01234'] } },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const verdicts = await resolver.evaluateConditions({
      template: t,
      resources: {},
      parameters: await resolver.resolveParameters(t, {}),
      suppliedParameterTexts: {},
      inheritedSecrets: new Map([['1234', '{{resolve:secretsmanager:parent:SecretString}}']]),
    });
    expect(verdicts).toEqual({ J: true });
  });

  it('of a top-level stack, it is its text', async () => {
    const { verdicts } = await evaluate(C, { stackName: 'TopLevel' });
    expect(verdicts).toEqual({ Joined: true });
  });

  it('of a context naming no stack, it is its text, never logged', async () => {
    const { verdicts } = await evaluate(C, { stackName: undefined } as Partial<ResolverContext>);
    expect(verdicts).toEqual({ Joined: true });
  });
});

describe('a plain Number Default is read as its text', () => {
  it('with no value supplied', async () => {
    const t = {
      Parameters: { N: { Type: 'Number', Default: '007' } },
      Mappings: { Pads: { '007': { Hit: 'text' }, '7': { Hit: 'number' } } },
      Conditions: {
        J: { 'Fn::Equals': [{ 'Fn::Join': ['', ['n', { Ref: 'N' }]] }, 'n007'] },
        F: { 'Fn::Equals': [{ 'Fn::FindInMap': ['Pads', { Ref: 'N' }, 'Hit'] }, 'text'] },
      },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const verdicts = await resolver.evaluateConditions({
      template: t,
      resources: {},
      parameters: await resolver.resolveParameters(t, {}),
    });
    expect(verdicts).toEqual({ J: true, F: true });
  });
});

describe('the held text is served only inside Conditions', () => {
  it('a context carrying held texts but no condition resolver reads the bound number', async () => {
    const t = { Parameters: { N: { Type: 'Number' } } } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const resolved = await resolver.resolve(
      { Ref: 'N' },
      { template: t, resources: {}, parameters: { N: 1 }, heldParameterTexts: new Map([['N', '01']]) }
    );
    expect(resolved).toBe(1);
  });

  it('a resource property reads the number, whatever text was given', async () => {
    const t = template({});
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const parameters = await resolver.resolveParameters(t, SUPPLIED);
    const resolved = await resolver.resolve(
      { A: { Ref: 'Pad' }, B: { 'Fn::Join': ['', [{ Ref: 'OnePoint' }]] } },
      { template: t, resources: {}, parameters }
    );
    expect(resolved).toEqual({ A: 1, B: '1' });
  });
});
