/** In Conditions an Fn::Select index reads its text as CloudFormation does, unless a secret can reach it. */
import { describe, expect, it, vi } from 'vite-plus/test';

const lines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]): void => void lines.push(args.map(String).join(' '));
  const fns = { debug: log, info: log, warn: log, error: log, setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { isMaskOnlyPlaintext } from '../../../src/deployment/secret-redaction/mask-only.js';
import { cfnIndexOfText, isPublicIndexText } from '../../../src/deployment/scalar-spelling.js';
import { isSelectOutOfBounds } from '../../../src/deployment/intrinsic-resolver/string-functions.js';
import { SelectIndexRefusalError } from '../../../src/utils/error-handler.js';
import type { ResolverContext } from '../../../src/deployment/intrinsic-resolver/context.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

/** Measured with CloudFormation CREATE change sets (#9402); `refused` is a template error. */
const CFN_GRAMMAR: ReadonlyArray<readonly [string, number | 'refused' | 'negative']> = [
  ['1', 1],
  ['01', 1],
  ['001', 1],
  ['+1', 1],
  ['+01', 1],
  ['0', 0],
  ['00', 0],
  ['-0', 0],
  ['+0', 0],
  ['-1', 'negative'],
  ['1.0', 'refused'],
  ['1e0', 'refused'],
  ['0x1', 'refused'],
  ['1.5', 'refused'],
  ['1_0', 'refused'],
  ['', 'refused'],
  [' 1', 'refused'],
  ['1 ', 'refused'],
  ['99999999999', 'refused'],
  ['2147483648', 'refused'],
];

describe("CloudFormation's index grammar", () => {
  it.each(CFN_GRAMMAR)('%j', (text, expected) => {
    const read = cfnIndexOfText(text);
    if (expected === 'refused') expect(read).toBeUndefined();
    else if (expected === 'negative') expect(read).toBeLessThan(0);
    else expect(Object.is(read, expected)).toBe(true);
  });
});

interface Kind {
  readonly name: string;
  readonly type: 'Number' | 'String';
  readonly noEcho: boolean;
  readonly given: string;
}

const KINDS: readonly Kind[] = [
  { name: 'Pad', type: 'Number', noEcho: false, given: '01' },
  { name: 'PadMore', type: 'Number', noEcho: false, given: '007' },
  { name: 'Plain', type: 'Number', noEcho: false, given: '1' },
  { name: 'Signed', type: 'String', noEcho: false, given: '+1' },
  { name: 'SecretPad', type: 'Number', noEcho: true, given: '0006' },
  { name: 'SecretOne', type: 'Number', noEcho: true, given: '0002' },
  { name: 'SecretText', type: 'String', noEcho: true, given: '0003' },
];

const LIST = Array.from({ length: 8 }, (_, i) => `v${i}`);

/** The text a Ref serves to the index: a secret Number keeps its number, a secret String its text. */
function sourceText(kind: Kind): string {
  return kind.noEcho && kind.type === 'Number' ? String(Number(kind.given)) : kind.given;
}

/** Each key maps to the index `'1'` when it is the given text, `'0'` when it is not. */
function mappings(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const kind of KINDS) {
    const canonical = String(Number(kind.given));
    out[`M${kind.name}`] = { [canonical]: { I: '0' }, [kind.given]: { I: '1' } };
    out[`D${kind.name}`] = { [canonical]: { I: '0' } };
  }
  return out;
}

/** [name, index operand over a Ref, the index text it yields from the text the Ref serves]. */
type Builder = readonly [string, (ref: unknown, name: string) => unknown, (src: string, kind: Kind) => string];

const BUILDERS: readonly Builder[] = [
  ['a Ref', (ref) => ref, (src) => src],
  ['an Fn::Join', (ref) => ({ 'Fn::Join': ['', [ref]] }), (src) => src],
  ['an Fn::Sub variable map', (ref) => ({ 'Fn::Sub': ['${X}', { X: ref }] }), (src) => src],
  ['an Fn::Select over a literal list', (ref) => ({ 'Fn::Select': [0, [ref, '0']] }), (src) => src],
  [
    'an Fn::FindInMap key',
    (ref, name) => ({ 'Fn::FindInMap': [`M${name}`, ref, 'I'] }),
    (src, kind) => (src === kind.given ? '1' : '0'),
  ],
  [
    'an Fn::FindInMap DefaultValue',
    (ref, name) => ({ 'Fn::FindInMap': [`D${name}`, ref, 'I', { DefaultValue: '1' }] }),
    (src, kind) => (src === String(Number(kind.given)) ? '0' : '1'),
  ],
];

/** CloudFormation's pick; a secret's index reads canonical digits alone, else it is refused. */
function pick(text: string, canonicalOnly: boolean): string | 'refused' {
  if (canonicalOnly && !/^(0|[1-9][0-9]*)$/.test(text)) return 'refused';
  const at = cfnIndexOfText(text);
  return at === undefined || at < 0 || at >= LIST.length ? 'refused' : LIST[at]!;
}

function template(conditions: Record<string, unknown>, extraParameters = {}): CloudFormationTemplate {
  return {
    Parameters: {
      ...Object.fromEntries(
        KINDS.map((kind) => [kind.name, { Type: kind.type, ...(kind.noEcho && { NoEcho: true }) }])
      ),
      ...extraParameters,
    },
    Mappings: mappings(),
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

describe('an Fn::Select index in a condition, over every builder and parameter kind', () => {
  const cases = KINDS.flatMap((kind) =>
    BUILDERS.map(([builder, build, yields]) => {
      const cfn = pick(yields(kind.given, kind), false);
      const expected = pick(yields(sourceText(kind), kind), kind.noEcho);
      return { label: `${builder} over ${kind.name}`, kind, operand: build({ Ref: kind.name }, kind.name), cfn, expected };
    })
  );

  it('a plain parameter gives CloudFormation\'s answer, a secret one keeps the bound reading', async () => {
    lines.length = 0;
    const conditions: Record<string, unknown> = {};
    for (const [i, c] of cases.entries()) {
      for (const element of LIST) {
        conditions[`C${i}_${element}`] = { 'Fn::Equals': [{ 'Fn::Select': [c.operand, LIST] }, element] };
      }
    }
    const { verdicts, bag } = await evaluate(conditions);
    const wrong = cases.flatMap((c, i) => {
      const picked = LIST.filter((element) => verdicts[`C${i}_${element}`] === true);
      const got = picked.length === 1 ? picked[0] : 'refused';
      return got === c.expected ? [] : [`${c.label}: picked ${got}, expected ${c.expected}`];
    });
    expect(wrong).toEqual([]);
    // Every plain case is CloudFormation's answer, and at least three per builder read text a number would not.
    expect(cases.filter((c) => !c.kind.noEcho && c.expected !== c.cfn).map((c) => c.label)).toEqual([]);
    for (const [builder] of BUILDERS) {
      const differing = cases.filter(
        (c) => c.label.startsWith(`${builder} over`) && !c.kind.noEcho && c.kind.given !== String(Number(c.kind.given))
      );
      expect(differing.length, builder).toBeGreaterThanOrEqual(3);
    }
    // A NoEcho String is recorded as itself, as before; a NoEcho Number is neither text nor number.
    for (const kind of KINDS.filter((k) => k.noEcho)) {
      for (const plaintext of kind.type === 'Number' ? [kind.given, String(Number(kind.given))] : []) {
        expect(bag.has(plaintext) || isMaskOnlyPlaintext(bag, plaintext), plaintext).toBe(false);
      }
      expect(lines.filter((line) => line.includes(kind.given)), kind.name).toEqual([]);
      if (kind.type === 'String') {
        const digits = new RegExp(`index ${Number(kind.given)}\\b`);
        expect(lines.filter((line) => digits.test(line)), kind.name).toEqual([]);
      }
    }
  });
});

describe('an index a secret can reach keeps the bound reading', () => {
  const padKey = { 'Fn::FindInMap': ['MPad', { Ref: 'Pad' }, 'I'] };
  // Read by its text, Pad (`01`) keys '1' and selects v1; by its number it keys '0' and selects v0.
  it.each<[string, unknown, string]>([
    ['an Fn::Select over a list holding a NoEcho parameter', { 'Fn::Select': [0, [padKey, { Ref: 'SecretPad' }]] }, 'v0'],
    [
      'an Fn::FindInMap whose DefaultValue is a NoEcho parameter',
      { 'Fn::FindInMap': ['MPad', { Ref: 'Pad' }, 'I', { DefaultValue: { Ref: 'SecretPad' } }] },
      'v0',
    ],
    [
      'an Fn::Join beside an unused NoEcho parameter',
      { 'Fn::Join': ['', [padKey, { 'Fn::Select': [0, ['', { Ref: 'SecretText' }]] }]] },
      'v0',
    ],
    ['an Fn::Select over a public list', { 'Fn::Select': [0, [padKey, '0']] }, 'v1'],
  ])('%s', async (_label, index, expected) => {
    const { verdicts } = await evaluate({
      C: { 'Fn::Equals': [{ 'Fn::Select': [index, LIST] }, expected] },
    });
    expect(verdicts).toEqual({ C: true });
  });

  it('a public index text over a list a secret can reach is refused, as before', async () => {
    lines.length = 0;
    const t = {
      Parameters: { S: { Type: 'String', NoEcho: true } },
      Mappings: { M: { k: { I: '01' } } },
      Conditions: {
        C: {
          'Fn::Equals': [
            { 'Fn::Select': [{ 'Fn::FindInMap': ['M', 'k', 'I'] }, { 'Fn::Split': ['', { Ref: 'S' }] }] },
            'x',
          ],
        },
      },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const verdicts = await resolver.evaluateConditions({
      template: t,
      resources: {},
      parameters: await resolver.resolveParameters(t, { S: '9876' }),
      recordedSecretValues: new Map(),
    });
    expect(verdicts).toEqual({ C: false });
    expect(lines.filter((line) => /resolved to "[9876]"|"[9876]" ===/.test(line))).toEqual([]);
  });

  it.each<[string, Partial<ResolverContext>]>([
    ['of a nested record', { stackName: 'Parent~Child' }],
    ['of a stack carrying a parent secret', { inheritedSecrets: new Map([['zzzz', '{{resolve:secretsmanager:p:SecretString}}']]) }],
    ['of a context naming no stack', { stackName: undefined } as Partial<ResolverContext>],
  ])('a supplied parameter %s', async (_label, extra) => {
    const { verdicts } = await evaluate(
      { C: { 'Fn::Equals': [{ 'Fn::Select': [{ 'Fn::FindInMap': ['MPad', { Ref: 'Pad' }, 'I'] }, LIST] }, 'v0'] } },
      extra
    );
    expect(verdicts).toEqual({ C: true });
  });
});

describe('which index texts are public', () => {
  const context = (parameters: Record<string, unknown> = {}): ResolverContext => ({
    template: template({}, { Text: { Type: 'String' } }),
    resources: {},
    parameters,
    suppliedParameterTexts: { Text: 'x' },
    stackName: 'TopLevel',
  });

  it.each<[string, unknown, boolean]>([
    ['a literal', '01', true],
    ['a pseudo parameter', { Ref: 'AWS::Region' }, true],
    ['a plain parameter', { Ref: 'Pad' }, true],
    ['a NoEcho Number', { Ref: 'SecretPad' }, false],
    ['a NoEcho String', { Ref: 'SecretText' }, false],
    ['an undeclared name', { Ref: 'Bucket' }, false],
    ['a dynamic reference', '{{resolve:ssm-secure:/x}}', false],
    ['a dynamic reference split across a Join', { 'Fn::Join': ['', ['{{reso', 'lve:ssm-secure:/x}}']] }, false],
    ['a dynamic reference split across a Sub', { 'Fn::Sub': ['{${X}{resolve:ssm-secure:/x}}', { X: '' }] }, false],
    ['a Sub with an escaped placeholder', { 'Fn::Sub': '${!Pad}' }, false],
    ['a Sub over a plain parameter', { 'Fn::Sub': '${Pad}' }, true],
    ['a Sub over a resource attribute', { 'Fn::Sub': '${Bucket.Arn}' }, false],
    ['an unknown intrinsic', { 'Fn::Base64': '1' }, false],
    ['a mapping name that is no literal', { 'Fn::FindInMap': [{ Ref: 'Pad' }, 'a', 'b'] }, false],
  ])('%s', (_label, node, expected) => {
    expect(isPublicIndexText(node, context())).toBe(expected);
  });

  it('a plain String parameter whose value is a dynamic reference', () => {
    const value = '{{resolve:ssm-secure:/x}}';
    expect(isPublicIndexText({ Ref: 'Text' }, context({ Text: value }))).toBe(false);
    expect(isPublicIndexText({ Ref: 'Text' }, context({ Text: '01' }))).toBe(true);
  });

  it('a mapping column the lookup never reads', () => {
    const c = context();
    (c.template.Mappings as Record<string, unknown>)['Wide'] = { k: { I: '01', Body: '{}' } };
    expect(isPublicIndexText({ 'Fn::FindInMap': ['Wide', { Ref: 'Pad' }, 'I'] }, c)).toBe(true);
    expect(isPublicIndexText({ 'Fn::FindInMap': ['Wide', { Ref: 'Pad' }, 'Body'] }, c)).toBe(false);
    expect(isPublicIndexText({ 'Fn::FindInMap': ['Wide', 'k', { Ref: 'Pad' }] }, c)).toBe(false);
    expect(isPublicIndexText({ 'Fn::FindInMap': ['Wide', 'k', '{{resolve:ssm:/col}}'] }, c)).toBe(false);
  });

  it('a mapping holding a dynamic reference', () => {
    const c = context();
    (c.template.Mappings as Record<string, unknown>)['Dyn'] = { k: { v: '{{resolve:ssm-secure:/x}}' } };
    expect(isPublicIndexText({ 'Fn::FindInMap': ['Dyn', 'k', 'v'] }, c)).toBe(false);
  });
});

describe('a public index text CloudFormation refuses fails the evaluation', () => {
  it.each(CFN_GRAMMAR.filter(([, expected]) => expected !== 0 && expected !== 1))(
    '%j',
    async (literal, expected) => {
      const outcome = evaluate({ C: { 'Fn::Equals': [{ 'Fn::Select': [literal, LIST] }, 'v1'] } });
      await expect(outcome).rejects.toSatisfy((error: unknown) => isSelectOutOfBounds(error));
      if (expected === 'negative') {
        await expect(outcome).rejects.not.toBeInstanceOf(SelectIndexRefusalError);
      } else {
        await expect(outcome).rejects.toBeInstanceOf(SelectIndexRefusalError);
      }
    }
  );

  it.each<[number, 'negative' | 'refused']>([
    [-1, 'negative'],
    [1.5, 'refused'],
    [2147483648, 'refused'],
  ])('the number literal %j', async (literal, expected) => {
    const outcome = evaluate({ C: { 'Fn::Equals': [{ 'Fn::Select': [literal, LIST] }, 'v1'] } });
    await expect(outcome).rejects.toSatisfy((error: unknown) => isSelectOutOfBounds(error));
    if (expected === 'refused') await expect(outcome).rejects.toBeInstanceOf(SelectIndexRefusalError);
  });

  it('names a padded index text it refuses as padded', async () => {
    const outcome = evaluate({ C: { 'Fn::Equals': [{ 'Fn::Select': [' 1 ', LIST] }, 'v1'] } });
    await expect(outcome).rejects.toBeInstanceOf(SelectIndexRefusalError);
    await expect(outcome).rejects.toThrow(/index \(string "1", padded with whitespace\) is not an integer/);
  });

  it('a Number parameter given a padded value reads it trimmed, as CloudFormation does', async () => {
    const t = {
      Parameters: { N: { Type: 'Number' } },
      Conditions: {
        Picked: { 'Fn::Equals': [{ 'Fn::Select': [{ Ref: 'N' }, LIST] }, 'v1'] },
        Joined: { 'Fn::Equals': [{ 'Fn::Join': ['', [{ Ref: 'N' }]] }, '1'] },
        Equal: { 'Fn::Equals': [{ Ref: 'N' }, '1'] },
      },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const supplied = { N: ' 1 ' };
    const verdicts = await resolver.evaluateConditions({
      template: t,
      resources: {},
      parameters: await resolver.resolveParameters(t, supplied),
      suppliedParameterTexts: supplied,
      stackName: 'TopLevel',
    });
    expect(verdicts).toEqual({ Picked: true, Joined: true, Equal: true });
  });

  it('names an integer past 32 bits as such', async () => {
    const outcome = evaluate({ C: { 'Fn::Equals': [{ 'Fn::Select': ['2147483648', LIST] }, 'v1'] } });
    await expect(outcome).rejects.toThrow(/is not a 32-bit integer/);
  });

  it('a Number parameter padded with a no-break space is not trimmed', async () => {
    const t = {
      Parameters: { N: { Type: 'Number' } },
      Conditions: { Equal: { 'Fn::Equals': [{ 'Fn::Join': ['', [{ Ref: 'N' }]] }, '1'] } },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const supplied = { N: '1\u00a0' };
    const parameters = await resolver.resolveParameters(t, supplied);
    const verdicts = await resolver.evaluateConditions({
      template: t,
      resources: {},
      parameters,
      suppliedParameterTexts: supplied,
      stackName: 'TopLevel',
    });
    expect(verdicts).toEqual({ Equal: false });
  });

  it('-0 selects the first element', async () => {
    const { verdicts } = await evaluate({ C: { 'Fn::Equals': [{ 'Fn::Select': ['-0', LIST] }, 'v0'] } });
    expect(verdicts['C']).toBe(true);
  });

  it('outside Conditions a text index stays refused as before', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolve({ 'Fn::Select': ['01', LIST] }, { template: template({}), resources: {} })
    ).rejects.not.toBeInstanceOf(SelectIndexRefusalError);
  });
});
