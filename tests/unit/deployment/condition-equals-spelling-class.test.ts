/**
 * `Fn::Equals` in Conditions compares what CloudFormation compares: every operand's TEXT, a Number
 * parameter's being the spelling it was given (go-to-k/cdkd#9253). Generated over operand kinds
 * on both sides, each with the text CloudFormation sees; a pair is equal exactly when the texts are.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const lines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]): void => void lines.push(args.map(String).join(' '));
  const fns = { debug: log, info: log, warn: log, error: log, setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  conditionParameterValues,
  sameConditionOperand,
} from '../../../src/deployment/scalar-spelling.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const PARAMETERS = {
  NumGiven: { Type: 'Number' },
  NumGivenCanonical: { Type: 'Number' },
  NumDefaultText: { Type: 'Number', Default: '1.50' },
  NumDefaultJson: { Type: 'Number', Default: 0 },
  NumOverridden: { Type: 'Number', Default: '7' },
  NumSecret: { Type: 'Number', NoEcho: true },
  NumSecretText: { Type: 'Number', NoEcho: true },
  NumZeroPad: { Type: 'Number' },
  NumOnePoint: { Type: 'Number' },
  NumsPad: { Type: 'List<Number>' },
  NumsSecret: { Type: 'List<Number>', NoEcho: true },
  Str: { Type: 'String' },
  Nums: { Type: 'List<Number>' },
  Words: { Type: 'CommaDelimitedList' },
};
const SUPPLIED = {
  NumGiven: '1.50',
  NumGivenCanonical: '0',
  NumOverridden: '1.5',
  NumSecret: '0',
  NumSecretText: '1.50',
  NumZeroPad: '01',
  NumOnePoint: '1.0',
  NumsPad: '01, 2',
  NumsSecret: '1.50, 2',
  Str: '0',
  Nums: '1.50, 2.50',
  Words: 'true,x',
};

const AT_ZERO = { 'Fn::FindInMap': ['Index', 'Of', 'First'] };

/** Each operand and the text CloudFormation compares for it. */
const KINDS: ReadonlyArray<readonly [string, unknown, string]> = [
  ['string "0"', '0', '0'],
  ['string "1.50"', '1.50', '1.50'],
  ['string "1.5"', '1.5', '1.5'],
  ['string "true"', 'true', 'true'],
  ['number 0', 0, '0'],
  ['number 1.5', 1.5, '1.5'],
  ['boolean true', true, 'true'],
  ['Number given "1.50"', { Ref: 'NumGiven' }, '1.50'],
  ['Number given "0"', { Ref: 'NumGivenCanonical' }, '0'],
  ['Number Default "1.50"', { Ref: 'NumDefaultText' }, '1.50'],
  ['Number JSON Default 0', { Ref: 'NumDefaultJson' }, '0'],
  ['Number given over its Default', { Ref: 'NumOverridden' }, '1.5'],
  ['NoEcho Number given "0"', { Ref: 'NumSecret' }, '0'],
  ['NoEcho Number given "1.50"', { Ref: 'NumSecretText' }, '1.50'],
  ['Number given "01"', { Ref: 'NumZeroPad' }, '01'],
  ['Number given "1.0"', { Ref: 'NumOnePoint' }, '1.0'],
  ['string "01"', '01', '01'],
  ['string "1.0"', '1.0', '1.0'],
  ['string "1"', '1', '1'],
  ['List<Number> member given "01"', { 'Fn::Select': [0, { Ref: 'NumsPad' }] }, '01'],
  ['List<Number> member at a Ref index', { 'Fn::Select': [{ Ref: 'Str' }, { Ref: 'NumsPad' }] }, '01'],
  ['List<Number> member at a string index', { 'Fn::Select': ['0', { Ref: 'NumsPad' }] }, '01'],
  ['List<Number> member at a FindInMap index', { 'Fn::Select': [AT_ZERO, { Ref: 'NumsPad' }] }, '01'],
  ['NoEcho List<Number> member at a FindInMap index', { 'Fn::Select': [AT_ZERO, { Ref: 'NumsSecret' }] }, '1.50'],
  ['String given "0"', { Ref: 'Str' }, '0'],
  ['List<Number> member', { 'Fn::Select': [0, { Ref: 'Nums' }] }, '1.50'],
  ['List<Number> member after a space', { 'Fn::Select': [1, { Ref: 'Nums' }] }, '2.50'],
  ['string "2.50"', '2.50', '2.50'],
  ['CommaDelimitedList member', { 'Fn::Select': [0, { Ref: 'Words' }] }, 'true'],
  ['Fn::Join over a Number', { 'Fn::Join': ['', [{ Ref: 'NumGiven' }]] }, '1.50'],
];

async function verdicts(
  conditions: Record<string, unknown>,
  supplied: Record<string, string> | undefined
): Promise<Record<string, boolean>> {
  const template = {
    Parameters: PARAMETERS,
    Mappings: { Index: { Of: { First: 0 } } },
    Conditions: conditions,
  } as unknown as CloudFormationTemplate;
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const parameters = await resolver.resolveParameters(template, SUPPLIED);
  return resolver.evaluateConditions({
    template,
    resources: {},
    parameters,
    ...(supplied && { suppliedParameterTexts: supplied }),
  });
}

describe('Fn::Equals compares operand texts, as CloudFormation does (#9253)', () => {
  const pairs = KINDS.flatMap(([leftName, left, leftText]) =>
    KINDS.map(([rightName, right, rightText]) => ({
      name: `${leftName} vs ${rightName}`,
      operands: [left, right],
      expected: leftText === rightText,
    }))
  );

  it('every pair of operand kinds, both orders', async () => {
    const conditions = Object.fromEntries(
      pairs.map((pair, i) => [`C${i}`, { 'Fn::Equals': pair.operands }])
    );
    const got = await verdicts(conditions, SUPPLIED);
    const wrong = pairs.filter((pair, i) => got[`C${i}`] !== pair.expected).map((p) => p.name);
    expect(wrong).toEqual([]);
    // Floors: the table holds equal pairs across kinds, not only a kind against itself.
    const crossKindEqual = pairs.filter(
      (pair) => pair.expected && pair.operands[0] !== pair.operands[1]
    );
    expect(crossKindEqual.length).toBeGreaterThanOrEqual(30);
    expect(pairs.filter((pair) => !pair.expected).length).toBeGreaterThanOrEqual(100);
  });

  it('without the supplied texts, a given Number compares by its canonical spelling', async () => {
    const got = await verdicts(
      {
        Given: { 'Fn::Equals': [{ Ref: 'NumGiven' }, '1.5'] },
        Default: { 'Fn::Equals': [{ Ref: 'NumDefaultText' }, '1.50'] },
        Canonical: { 'Fn::Equals': [{ Ref: 'NumGivenCanonical' }, '0'] },
      },
      undefined
    );
    expect(got).toEqual({ Given: true, Default: true, Canonical: true });
  });
});

describe('a Number parameter as an Fn::Select index in a condition', () => {
  it.each(['1', '01', '1.0', ' 1'])('given %j selects by its value', async (given) => {
    const template = {
      Parameters: { I: { Type: 'Number' } },
      Conditions: { C: { 'Fn::Equals': [{ 'Fn::Select': [{ Ref: 'I' }, ['a', 'b']] }, 'b'] } },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const got = await resolver.evaluateConditions({
      template,
      resources: {},
      parameters: await resolver.resolveParameters(template, { I: given }),
      suppliedParameterTexts: { I: given },
    });
    expect(got['C']).toBe(true);
  });

  it('evaluations of one template at other indexes each read their own position', async () => {
    const template = {
      Parameters: { L: { Type: 'List<Number>' }, Key: { Type: 'String' } },
      Mappings: { At: { A: { I: 0 }, B: { I: 1 } } },
      Conditions: {
        C: {
          'Fn::Equals': [{ 'Fn::Select': [{ 'Fn::FindInMap': ['At', { Ref: 'Key' }, 'I'] }, { Ref: 'L' }] }, '01'],
        },
      },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const verdict = async (key: string): Promise<boolean | undefined> => {
      const supplied = { L: '01, 1.0', Key: key };
      return (
        await resolver.evaluateConditions({
          template,
          resources: {},
          parameters: await resolver.resolveParameters(template, supplied),
          suppliedParameterTexts: supplied,
        })
      )['C'];
    };
    expect([await verdict('A'), await verdict('B')]).toEqual([true, false]);
    // Concurrent evaluations of one template node must not read each other's positions.
    expect(await Promise.all([verdict('A'), verdict('B'), verdict('A')])).toEqual([true, false, true]);
  });

  it('a List<Number> member given "01" selects by its value too', async () => {
    const template = {
      Parameters: { L: { Type: 'List<Number>' } },
      Conditions: {
        C: {
          'Fn::Equals': [
            { 'Fn::Select': [{ 'Fn::Select': [0, { Ref: 'L' }] }, ['a', 'b']] },
            'b',
          ],
        },
      },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const got = await resolver.evaluateConditions({
      template,
      resources: {},
      parameters: await resolver.resolveParameters(template, { L: '01, 0' }),
      suppliedParameterTexts: { L: '01, 0' },
    });
    expect(got['C']).toBe(true);
  });
});

describe('a NoEcho Number parameter compared by its text', () => {
  it('is never logged as that text', async () => {
    lines.length = 0;
    const template = {
      Parameters: { S: { Type: 'Number', NoEcho: true } },
      Conditions: { C: { 'Fn::Equals': [{ Ref: 'S' }, '7.25'] } },
    } as unknown as CloudFormationTemplate;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const got = await resolver.evaluateConditions({
      template,
      resources: {},
      parameters: await resolver.resolveParameters(template, { S: '7.250' }),
      suppliedParameterTexts: { S: '7.250' },
    });
    expect(got['C']).toBe(false);
    expect(lines.some((line) => line.includes('Fn::Equals'))).toBe(true);
    expect(lines.filter((line) => line.includes('7.250'))).toEqual([]);
  });
});

describe('sameConditionOperand', () => {
  it.each([
    [['1', 2], ['1', '2'], true],
    [['1', '2'], ['1', '3'], false],
    [['1', '2'], ['1'], false],
    [['1'], '1', false],
    [{ a: 1 }, { a: 1 }, true],
    [{ a: 1 }, '[object Object]', false],
    [null, 'null', false],
  ])('%j vs %j is %s', (a, b, expected) => {
    expect(sameConditionOperand(a, b)).toBe(expected);
  });
});

describe('conditionParameterValues', () => {
  const template = { Parameters: PARAMETERS } as unknown as CloudFormationTemplate;

  it('keeps the bound value where the supplied text does not bind to it', () => {
    const bound = { NumGiven: 2 };
    expect(conditionParameterValues(template, bound, SUPPLIED)).toBe(bound);
  });

  it('never rebinds a NoEcho Number parameter', () => {
    const bound = { NumSecret: 0 };
    expect(conditionParameterValues(template, bound, SUPPLIED)).toBe(bound);
  });

  it('keeps a parameter named __proto__ as an own value', () => {
    const declared = {
      Parameters: { ['__proto__']: { Type: 'Number' } },
    } as unknown as CloudFormationTemplate;
    const bound = Object.create(null) as Record<string, unknown>;
    bound['__proto__'] = 1.5;
    const spelled = conditionParameterValues(declared, bound, { ['__proto__']: '1.50' })!;
    expect(Object.hasOwn(spelled, '__proto__')).toBe(true);
    expect(spelled['__proto__']).toBe('1.50');
  });

  it('copies the bag, leaving the bound values for resources untouched', () => {
    const bound = { NumGiven: 1.5, Str: '0' };
    const spelled = conditionParameterValues(template, bound, SUPPLIED);
    expect(spelled).toEqual({ NumGiven: '1.50', Str: '0' });
    expect(bound).toEqual({ NumGiven: 1.5, Str: '0' });
  });
});
