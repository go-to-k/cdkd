/** A Number parameter whose text may be a secret is compared by that text in Conditions, which nothing else sees. */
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
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

/** Each way a parameter's text may be a secret, given `0042`; `bound` is its number's text. */
const ARMS: ReadonlyArray<readonly [string, Record<string, unknown>, Partial<ResolverContext>]> = [
  ['NoEcho', { Type: 'Number', NoEcho: true }, { stackName: 'Top' }],
  ['passed to a nested stack', { Type: 'Number' }, { stackName: 'Parent~Child' }],
  [
    'beside a parent secret',
    { Type: 'Number' },
    { stackName: 'Top', inheritedSecrets: new Map([['0042', '{{resolve:secretsmanager:p:SecretString}}']]) },
  ],
  ['in a context naming no stack', { Type: 'Number' }, { stackName: undefined }],
];
const GIVEN = '0042';
const BOUND = '42';

/** [label, operand over node S, what CloudFormation yields from a text]. */
const SHAPES: ReadonlyArray<readonly [string, (s: unknown) => unknown, (t: string) => unknown]> = [
  ['Fn::Join', (s) => ({ 'Fn::Join': ['-', ['a', s]] }), (t) => `a-${t}`],
  ['Fn::Join over Fn::Split', (s) => ({ 'Fn::Join': ['|', { 'Fn::Split': ['4', s] }] }), (t) => t.split('4').join('|')],
  ['Fn::Sub ${}', () => ({ 'Fn::Sub': 'a${S}b' }), (t) => `a${t}b`],
  ['Fn::Sub variable map', (s) => ({ 'Fn::Sub': ['a${X}${!S}', { X: s }] }), (t) => `a${t}\${S}`],
  ['Fn::Sub with a pseudo parameter', () => ({ 'Fn::Sub': '${AWS::Region}/${S}' }), (t) => `us-east-1/${t}`],
  ['Fn::Select over a literal list', (s) => ({ 'Fn::Select': ['1', ['x', s]] }), (t) => t],
  ['Fn::FindInMap key', (s) => ({ 'Fn::FindInMap': ['M', s, 'K'] }), (t) => `v${t}`],
  ['Fn::FindInMap second key', (s) => ({ 'Fn::FindInMap': ['N', 'k', s] }), (t) => `w${t}`],
  [
    'Fn::FindInMap DefaultValue',
    (s) => ({ 'Fn::FindInMap': ['M', 'missing', 'K', { DefaultValue: { 'Fn::Join': ['', [s]] } }] }),
    (t) => t,
  ],
  ['Fn::Base64', (s) => ({ 'Fn::Base64': s }), (t) => Buffer.from(t).toString('base64')],
  ['Fn::Base64 over Fn::Join', (s) => ({ 'Fn::Base64': { 'Fn::Join': ['', ['p', s]] } }), (t) => Buffer.from(`p${t}`).toString('base64')],
  ['Fn::Split', (s) => ({ 'Fn::Split': ['4', s] }), (t) => t.split('4')],
];

function template(definition: Record<string, unknown>, conditions: Record<string, unknown>): CloudFormationTemplate {
  return {
    Parameters: { S: definition, Other: { Type: 'String' } },
    Mappings: {
      M: { [GIVEN]: { K: `v${GIVEN}` }, [BOUND]: { K: `v${BOUND}` } },
      N: { k: { [GIVEN]: `w${GIVEN}`, [BOUND]: `w${BOUND}` } },
    },
    Conditions: conditions,
    Resources: {},
  } as unknown as CloudFormationTemplate;
}

async function evaluate(
  definition: Record<string, unknown>,
  conditions: Record<string, unknown>,
  extra: Partial<ResolverContext>
): Promise<{ verdicts: Record<string, boolean>; bag: Map<string, string> }> {
  const t = template(definition, conditions);
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const supplied = { S: GIVEN, Other: 'o' };
  const bag = new Map<string, string>();
  const parameters = await resolver.resolveParameters(t, supplied);
  // Binding logs a plain value as given; only the condition pass is under test.
  lines.length = 0;
  const verdicts = await resolver.evaluateConditions({
    template: t,
    resources: {},
    parameters,
    suppliedParameterTexts: supplied,
    recordedSecretValues: bag,
    ...extra,
  });
  return { verdicts, bag };
}

/** Every text, piece and encoding of the secret and its number that a shape could derive. */
function derived(): string[] {
  const out = new Set<string>();
  for (const t of [GIVEN, BOUND]) {
    for (const [, , yields] of SHAPES) {
      const value = yields(t);
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item === 'string' && item.includes('42')) out.add(item);
      }
    }
  }
  return [...out];
}

describe.each(ARMS)('a Number parameter %s, given 0042', (_arm, definition, extra) => {
  it('every shape compares its text, and no text, piece or encoding is logged or recorded', async () => {
    lines.length = 0;
    const conditions: Record<string, unknown> = {};
    const node = { Ref: 'S' };
    for (const [i, [, build, yields]] of SHAPES.entries()) {
      conditions[`Text${i}`] = { 'Fn::Equals': [build(node), yields(GIVEN)] };
      conditions[`Bound${i}`] = { 'Fn::Equals': [yields(BOUND), build(node)] };
    }
    const { verdicts, bag } = await evaluate(definition, conditions, extra);
    const wrong = SHAPES.flatMap(([label], i) => [
      ...(verdicts[`Text${i}`] === true ? [] : [`${label}: the text is not equal`]),
      ...(verdicts[`Bound${i}`] === false ? [] : [`${label}: the number is equal`]),
    ]);
    expect(wrong).toEqual([]);

    const needles = derived();
    expect(needles.length).toBeGreaterThanOrEqual(10);
    for (const plaintext of needles) {
      expect(bag.has(plaintext) || isMaskOnlyPlaintext(bag, plaintext), plaintext).toBe(false);
      expect(lines.filter((line) => line.includes(plaintext)), plaintext).toEqual([]);
    }
    const unrelated = { A: GIVEN, B: BOUND, C: 'MA==', D: needles };
    expect(redactSecretsForState(unrelated, bag)).toEqual(unrelated);
  });

  it('a missing key is false, and the refusal names no key', async () => {
    lines.length = 0;
    const { verdicts } = await evaluate(
      definition,
      {
        Missing: { 'Fn::Equals': [{ 'Fn::FindInMap': ['N', { 'Fn::Join': ['', ['k', { Ref: 'S' }]] }, 'K'] }, 'x'] },
        Named: { 'Fn::Equals': [{ 'Fn::FindInMap': [{ 'Fn::Sub': 'Map${S}' }, 'k', 'K'] }, 'x'] },
      },
      extra
    );
    expect(verdicts).toEqual({ Missing: false, Named: false });
    expect(lines.filter((line) => line.includes(GIVEN))).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['a dynamic reference spelled in the operand', { 'Fn::Sub': '{{resolve:ssm-secure:/demo/${S}}}' }],
    ['a dynamic reference joined from pieces', { 'Fn::Join': ['', ['{{reso', 'lve:ssm-secure:/demo/', { Ref: 'S' }, '}}']] }],
    ['an Fn::Select index read from it', { 'Fn::Select': [{ Ref: 'S' }, ['a']] }],
    ['a join with a delimiter outside the closed set', { 'Fn::Join': [{ Ref: 'Other' }, [{ Ref: 'S' }]] }],
  ])('%s takes the ordinary resolution, which never sees the text', async (_label, operand) => {
    lines.length = 0;
    const outcome = await evaluate(definition, { C: { 'Fn::Equals': [operand, 'x'] } }, extra).then(
      ({ verdicts, bag }) => ({ verdicts, bag, message: '' }),
      (error: Error) => ({ verdicts: { C: false }, bag: new Map<string, string>(), message: error.message })
    );
    expect(outcome.verdicts).toEqual({ C: false });
    expect(outcome.message).not.toContain(GIVEN);
    // The ordinary resolution read the parameter: the evaluator never logs a Ref.
    expect(lines.some((line) => line.startsWith('Resolved Ref to parameter'))).toBe(true);
    expect(lines.filter((line) => line.includes(GIVEN))).toEqual([]);
    expect([...outcome.bag.keys()].filter((plaintext) => plaintext.includes(GIVEN))).toEqual([]);
  });
});

describe('a parameter the evaluation reads is recorded as its Ref records it', () => {
  it('a NoEcho String read beside the Number stays masked on a later line', async () => {
    lines.length = 0;
    const t = {
      Parameters: { S: { Type: 'Number', NoEcho: true }, Pw: { Type: 'String', NoEcho: true } },
      Conditions: {
        A: { 'Fn::Equals': [{ 'Fn::Join': ['', [{ Ref: 'Pw' }, { Ref: 'S' }]] }, 'x'] },
        B: { 'Fn::Equals': ['hunter22', 'y'] },
      },
      Resources: {},
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const supplied = { S: GIVEN, Pw: 'hunter22' };
    const parameters = await resolver.resolveParameters(t, supplied);
    lines.length = 0;
    const verdicts = await resolver.evaluateConditions({
      template: t,
      resources: {},
      parameters,
      suppliedParameterTexts: supplied,
      recordedSecretValues: new Map<string, string>(),
      stackName: 'Top',
    });
    expect(verdicts).toEqual({ A: false, B: false });
    expect(lines.filter((line) => line.startsWith('Resolved Ref to parameter'))).toEqual([]);
    expect(lines.some((line) => line.startsWith('Resolved Fn::Equals'))).toBe(true);
    expect(lines.filter((line) => line.includes('hunter22'))).toEqual([]);
  });
});

describe('the comparison logs no operand beside its verdict', () => {
  it('the literal compared with a secret is not printed', async () => {
    lines.length = 0;
    const { verdicts } = await evaluate(
      { Type: 'Number', NoEcho: true },
      {
        Bare: { 'Fn::Equals': [{ Ref: 'S' }, 'c0042'] },
        Joined: { 'Fn::Equals': [{ 'Fn::Join': ['', ['c', { Ref: 'S' }]] }, 'c0042'] },
      },
      { stackName: 'Top' }
    );
    expect(verdicts).toEqual({ Bare: false, Joined: true });
    expect(lines.filter((line) => line.includes('c0042'))).toEqual([]);
  });

  it('a plain top-level Number keeps its operands in the log', async () => {
    lines.length = 0;
    const { verdicts } = await evaluate(
      { Type: 'Number' },
      { Joined: { 'Fn::Equals': [{ 'Fn::Join': ['', ['c', { Ref: 'S' }]] }, 'c0042'] } },
      { stackName: 'Top' }
    );
    expect(verdicts).toEqual({ Joined: true });
    expect(lines.filter((line) => line.startsWith('Resolved Fn::Equals') && line.includes('c0042'))).toHaveLength(1);
  });
});
