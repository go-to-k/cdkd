/**
 * Every intrinsic that builds text in Conditions from a Number parameter sees the text it was
 * given, as CloudFormation does, also for a NoEcho one and an integer given `01` / `1.0`
 * (go-to-k/cdkd#9388). Generated over intrinsic builders x parameter kinds; the NoEcho texts are
 * recorded for log masking only, never as a persisted-redaction needle.
 */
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
import { maskRecordedSecretsInText } from '../../../src/deployment/secret-redaction/mask-errors.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

interface Kind {
  readonly name: string;
  readonly type: 'Number' | 'List<Number>';
  readonly noEcho: boolean;
  readonly given: string;
}

const KINDS: readonly Kind[] = [
  { name: 'SecretZero', type: 'Number', noEcho: true, given: '0' },
  { name: 'SecretPad', type: 'Number', noEcho: true, given: '007' },
  { name: 'SecretFrac', type: 'Number', noEcho: true, given: '4.50' },
  { name: 'SecretExp', type: 'Number', noEcho: true, given: '1e3' },
  { name: 'Pad', type: 'Number', noEcho: false, given: '01' },
  { name: 'OnePoint', type: 'Number', noEcho: false, given: '1.0' },
  { name: 'SecretList', type: 'List<Number>', noEcho: true, given: '06, 8.25' },
  { name: 'PadList', type: 'List<Number>', noEcho: false, given: '01, 2' },
];

/** The texts CloudFormation reads, and the canonical spelling cdkd read before the fix. */
function texts(kind: Kind): { text: string[]; canonical: string[] } {
  const text = kind.given.split(',').map((item) => item.trim());
  return { text, canonical: text.map((item) => String(Number(item))) };
}

/** Builds an operand over a scalar-yielding node, and the text it yields from a scalar text. */
type Builder = readonly [string, (node: unknown, name: string) => unknown, (t: string) => string];

const SCALAR_BUILDERS: readonly Builder[] = [
  ['Fn::Join', (n) => ({ 'Fn::Join': ['', ['<', n, '>']] }), (t) => `<${t}>`],
  ['Fn::Sub variable map', (n) => ({ 'Fn::Sub': ['<${X}>', { X: n }] }), (t) => `<${t}>`],
  ['Fn::Split then Fn::Join', (n) => ({ 'Fn::Join': ['|', { 'Fn::Split': ['.', n] }] }), (t) => t.split('.').join('|')],
  ['Fn::FindInMap key', (n, name) => ({ 'Fn::FindInMap': [`M${name}`, n, 'K'] }), (t) => `text:${t}`],
  ['Fn::Select over a literal list', (n) => ({ 'Fn::Select': [0, [n, 'x']] }), (t) => t],
];

/** Scalar-yielding nodes per kind: the Ref itself, or a list member. */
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
  readonly expected: string;
  readonly canonical: string;
}

function cases(): Case[] {
  const out: Case[] = [];
  for (const kind of KINDS) {
    const { text, canonical } = texts(kind);
    for (const [nodeName, node, at] of scalarNodes(kind)) {
      for (const [builderName, build, yields] of SCALAR_BUILDERS) {
        out.push({
          label: `${builderName} over ${kind.name} ${nodeName}`,
          operand: build(node, kind.name),
          expected: yields(text[at]!),
          canonical: yields(canonical[at]!),
        });
      }
      if (kind.type === 'Number') {
        out.push({
          label: `Fn::Sub \${} over ${kind.name}`,
          operand: { 'Fn::Sub': `<\${${kind.name}}>` },
          expected: `<${text[0]}>`,
          canonical: `<${canonical[0]}>`,
        });
      }
    }
    if (kind.type === 'List<Number>') {
      out.push({
        label: `Fn::Join over the whole ${kind.name}`,
        operand: { 'Fn::Join': [',', { Ref: kind.name }] },
        expected: text.join(','),
        canonical: canonical.join(','),
      });
    }
  }
  return out;
}

function template(conditions: Record<string, unknown>): CloudFormationTemplate {
  const mappings: Record<string, unknown> = {};
  for (const kind of KINDS) {
    const keys: Record<string, unknown> = {};
    const { text, canonical } = texts(kind);
    for (const [i, t] of text.entries()) {
      keys[canonical[i]!] = { K: `number:${canonical[i]}` };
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
  conditions: Record<string, unknown>
): Promise<{ verdicts: Record<string, boolean>; bag: Map<string, string> }> {
  const t = template(conditions);
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const bag = new Map<string, string>();
  const verdicts = await resolver.evaluateConditions({
    template: t,
    resources: {},
    parameters: await resolver.resolveParameters(t, SUPPLIED),
    suppliedParameterTexts: SUPPLIED,
    recordedSecretValues: bag,
  });
  return { verdicts, bag };
}

const NOECHO_TEXTS = KINDS.filter((kind) => kind.noEcho).flatMap((kind) => {
  const { text, canonical } = texts(kind);
  return [...text, ...canonical];
});

describe('text-building intrinsics in Conditions see a Number parameter as given (#9388)', () => {
  const all = cases();

  it('every builder over every parameter kind gives CloudFormation answer', async () => {
    lines.length = 0;
    const conditions: Record<string, unknown> = {};
    for (const [i, c] of all.entries()) {
      conditions[`Text${i}`] = { 'Fn::Equals': [c.operand, c.expected] };
      if (c.canonical !== c.expected) {
        conditions[`Canonical${i}`] = { 'Fn::Equals': [c.operand, c.canonical] };
      }
    }
    const { verdicts, bag } = await evaluate(conditions);
    const wrong = all.flatMap((c, i) => [
      ...(verdicts[`Text${i}`] === true ? [] : [`${c.label}: not equal to ${c.expected}`]),
      ...(c.canonical !== c.expected && verdicts[`Canonical${i}`] !== false
        ? [`${c.label}: equal to ${c.canonical}`]
        : []),
    ]);
    expect(wrong).toEqual([]);
    // Floors: the table holds cases where the text and its canonical number differ, per builder.
    for (const [builderName] of SCALAR_BUILDERS) {
      const differing = all.filter(
        (c) => c.label.startsWith(`${builderName} over`) && c.canonical !== c.expected
      );
      expect(differing.length, builderName).toBeGreaterThanOrEqual(5);
    }

    // No NoEcho text, nor its number, becomes a persisted-redaction needle.
    for (const plaintext of NOECHO_TEXTS) {
      expect(bag.has(plaintext), plaintext).toBe(false);
      expect(isMaskOnlyPlaintext(bag, plaintext), plaintext).toBe(false);
    }
    const unrelated = { A: '0', B: '007', C: 'x007y', D: '1e3', E: '4.50', F: ['06', '8.25'] };
    expect(redactSecretsForState(unrelated, bag)).toEqual(unrelated);
    expect(maskRecordedSecretsInText('v-007-1e3-4.50', bag)).toBe('v-007-1e3-4.50');

    // ...and none is printed.
    expect(lines.length).toBeGreaterThan(all.length);
    for (const plaintext of ['007', '4.50', '1e3', '06', '8.25', '4.5', '1000']) {
      expect(lines.filter((line) => line.includes(plaintext)), plaintext).toEqual([]);
    }
  });
});

describe('an Fn::Select index from a Number parameter reads it by value', () => {
  const LIST = Array.from({ length: 8 }, (_, i) => `v${i}`);

  it.each([
    ['Pad', 'v1'],
    ['OnePoint', 'v1'],
    ['SecretZero', 'v0'],
    ['SecretPad', 'v7'],
  ])('%s', async (name, expected) => {
    const { verdicts } = await evaluate({
      C: { 'Fn::Equals': [{ 'Fn::Select': [{ Ref: name }, LIST] }, expected] },
      Member: {
        'Fn::Equals': [{ 'Fn::Select': [{ 'Fn::Select': [0, { Ref: 'PadList' }] }, LIST] }, 'v1'],
      },
    });
    expect(verdicts).toEqual({ C: true, Member: true });
  });

  it('while the list beside the index keeps its texts', async () => {
    const { verdicts } = await evaluate({
      C: { 'Fn::Equals': [{ 'Fn::Select': [{ Ref: 'Pad' }, { Ref: 'PadList' }] }, '2'] },
      D: { 'Fn::Equals': [{ 'Fn::Select': [{ Ref: 'SecretZero' }, { Ref: 'PadList' }] }, '01'] },
    });
    expect(verdicts).toEqual({ C: true, D: true });
  });
});

describe('a NoEcho Number text alone in its template is never printed', () => {
  // One parameter per template: a short NoEcho one would taint every display and hide a leak.
  it.each(['1234.50', '1e3', '00042'])('given %j', async (given) => {
    lines.length = 0;
    const t = {
      Parameters: { S: { Type: 'Number', NoEcho: true } },
      Mappings: { M: { Other: { K: 'v' } } },
      Conditions: {
        J: { 'Fn::Equals': [{ 'Fn::Join': ['-', ['a', { Ref: 'S' }]] }, `a-${given}`] },
        U: { 'Fn::Equals': [{ 'Fn::Sub': 'a-${S}' }, `a-${given}`] },
        F: { 'Fn::Equals': [{ 'Fn::FindInMap': ['M', { Ref: 'S' }, 'K'] }, 'v'] },
      },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const bag = new Map<string, string>();
    const verdicts = await resolver.evaluateConditions({
      template: t,
      resources: {},
      parameters: await resolver.resolveParameters(t, { S: given }),
      suppliedParameterTexts: { S: given },
      recordedSecretValues: bag,
    });
    expect(verdicts).toEqual({ J: true, U: true, F: false });
    expect(lines.some((line) => line.includes('Fn::Join'))).toBe(true);
    const canonical = String(Number(given));
    const leaks = lines.filter(
      (line) => line.includes(given) || line.includes(canonical) || /\*\*\*[0-9]/.test(line)
    );
    expect(leaks).toEqual([]);
    expect(bag.has(given) || isMaskOnlyPlaintext(bag, given)).toBe(false);
  });
});

describe('a NoEcho Number Default is read as its text', () => {
  it('with no value supplied', async () => {
    const t = {
      Parameters: { S: { Type: 'Number', NoEcho: true, Default: '007' } },
      Mappings: { Pads: { '007': { Hit: 'text' }, '7': { Hit: 'number' } } },
      Conditions: {
        J: { 'Fn::Equals': [{ 'Fn::Join': ['', ['n', { Ref: 'S' }]] }, 'n007'] },
        F: { 'Fn::Equals': [{ 'Fn::FindInMap': ['Pads', { Ref: 'S' }, 'Hit'] }, 'text'] },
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
});

describe('outside Conditions a Number parameter stays its bound number', () => {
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
