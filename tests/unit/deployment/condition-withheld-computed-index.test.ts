/** An `Fn::Select` at a computed index no withheld text reaches picks from a withheld parameter's text. */
import { describe, expect, it, vi } from 'vite-plus/test';

const lines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const log = (...args: unknown[]): void => void lines.push(args.map(String).join(' '));
  const fns = { debug: log, info: log, warn: log, error: log, setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { isMaskOnlyPlaintext } from '../../../src/deployment/secret-redaction/mask-only.js';
import type { ResolverContext } from '../../../src/deployment/intrinsic-resolver/context.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const GIVEN = '0042';
const BOUND = '42';

/** Each way `S`'s text may be withheld, and a plain Number whose `Ref` serves its text everywhere. */
const ARMS: ReadonlyArray<readonly [string, Record<string, unknown>, Partial<ResolverContext>]> = [
  ['NoEcho', { Type: 'Number', NoEcho: true }, { stackName: 'Top' }],
  ['passed to a nested stack', { Type: 'Number' }, { stackName: 'Parent~Child' }],
  [
    'beside a parent secret',
    { Type: 'Number' },
    { stackName: 'Top', inheritedSecrets: new Map([['zz-unrelated', '{{resolve:secretsmanager:p:SecretString}}']]) },
  ],
  ['in a context naming no stack', { Type: 'Number' }, { stackName: undefined }],
  ['plain, at the top level', { Type: 'Number' }, { stackName: 'Top' }],
];

/** Operands at a computed index that yield `name`'s value when `I` is `0`. */
const OUTSIDE: ReadonlyArray<readonly [string, (name: string) => unknown]> = [
  ['Fn::Select at a computed index', (n) => ({ 'Fn::Select': [{ Ref: 'I' }, [{ Ref: n }, 'x']] })],
  [
    'Fn::Join beside an Fn::Select at a computed index over a public list',
    (n) => ({ 'Fn::Join': ['', [{ 'Fn::Select': [{ Ref: 'I' }, ['', 'x']] }, { Ref: n }]] }),
  ],
  [
    'Fn::Select at a computed index over Fn::Split of Fn::Sub',
    (n) => ({ 'Fn::Select': [{ Ref: 'I' }, { 'Fn::Split': [',', { 'Fn::Sub': `\${${n}},x` }] }] }),
  ],
  [
    'Fn::Sub variable at a computed index',
    (n) => ({ 'Fn::Sub': ['${V}', { V: { 'Fn::Select': [{ Ref: 'I' }, [{ Ref: n }]] } }] }),
  ],
];

async function evaluate(
  definition: Record<string, unknown>,
  conditions: Record<string, unknown>,
  extra: Partial<ResolverContext>,
  supplied: Record<string, string>
): Promise<{ verdicts: Record<string, boolean>; bag: Map<string, string> }> {
  const template = {
    Parameters: {
      S: definition,
      T: { Type: 'Number', NoEcho: true },
      I: { Type: 'String' },
      Other: { Type: 'String' },
      L: { Type: 'List<Number>', Default: '1' },
      P: { Type: 'Number', Default: '1' },
      W: { Type: 'String', NoEcho: true, Default: 'w' },
      Q: { Type: 'Number', NoEcho: true, Default: '0' },
    },
    Mappings: {
      At: { [GIVEN]: { I: '1' }, [BOUND]: { I: '0' } },
      Hit: { [GIVEN]: { I: 'hit' }, [BOUND]: { I: 'miss' } },
    },
    Conditions: conditions,
    Resources: {},
  } as unknown as CloudFormationTemplate;
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const bag = new Map<string, string>();
  const texts = { I: '0', Other: '-', ...supplied };
  const parameters = await resolver.resolveParameters(template, texts);
  lines.length = 0;
  const verdicts = await resolver.evaluateConditions({
    template,
    resources: {},
    parameters,
    suppliedParameterTexts: texts,
    recordedSecretValues: bag,
    ...extra,
  });
  return { verdicts, bag };
}

describe.each(ARMS)('a Number parameter S %s, given 0042', (arm, definition, extra) => {
  it('a bare Ref equals an operand reading the same parameter at a computed index, both orders', async () => {
    const conditions: Record<string, unknown> = {};
    for (const [i, [, build]] of OUTSIDE.entries()) {
      conditions[`Left${i}`] = { 'Fn::Equals': [build('S'), { Ref: 'S' }] };
      conditions[`Right${i}`] = { 'Fn::Equals': [{ Ref: 'S' }, build('S')] };
      conditions[`Not${i}`] = { 'Fn::Equals': [{ Ref: 'S' }, { 'Fn::Join': ['', ['n', build('S')]] }] };
    }
    const { verdicts, bag } = await evaluate(definition, conditions, extra, { S: GIVEN, T: BOUND });
    const wrong = OUTSIDE.flatMap(([label], i) => [
      ...(verdicts[`Left${i}`] === true ? [] : [`${label}: left is not equal`]),
      ...(verdicts[`Right${i}`] === true ? [] : [`${label}: right is not equal`]),
      ...(verdicts[`Not${i}`] === false ? [] : [`${label}: a different text is equal`]),
    ]);
    expect(wrong).toEqual([]);
    if (definition['NoEcho'] === true) {
      expect(lines.filter((line) => line.includes(GIVEN))).toEqual([]);
      expect(bag.has(GIVEN) || isMaskOnlyPlaintext(bag, GIVEN)).toBe(false);
      const equals = lines.filter((line) => line.startsWith('Resolved Fn::Equals'));
      expect(equals.length).toBeGreaterThanOrEqual(OUTSIDE.length * 3);
      expect(equals.filter((line) => line.includes(BOUND))).toEqual([]);
    }
  });

  it('a bare Ref of a second NoEcho parameter keeps its text beside an operand reading S', async () => {
    const conditions: Record<string, unknown> = {};
    for (const [i, [, build]] of OUTSIDE.entries()) {
      conditions[`Left${i}`] = { 'Fn::Equals': [build('S'), { Ref: 'T' }] };
      conditions[`Right${i}`] = { 'Fn::Equals': [{ Ref: 'T' }, build('S')] };
    }
    // S is given 42 and T 0042: CloudFormation compares 42 with 0042.
    const { verdicts } = await evaluate(definition, conditions, extra, { S: BOUND, T: GIVEN });
    expect(Object.entries(verdicts).filter(([, verdict]) => verdict)).toEqual([]);
    expect(Object.keys(verdicts)).toHaveLength(OUTSIDE.length * 2);
  });

  it.each<[string, (s: unknown) => unknown, string, boolean]>([
    ['a literal spelling the text, picked at a computed index', (s) => ({ 'Fn::Select': [{ Ref: 'I' }, ['00', s]] }), '00', true],
    ['an index read from it', () => ({ 'Fn::Select': [{ Ref: 'S' }, ['0', '1']] }), '00', false],
    [
      'an Fn::Sub variable map shadowing it',
      () => ({ 'Fn::Sub': ['${S}', { S: { 'Fn::Select': [{ Ref: 'I' }, [{ Ref: 'T' }, 'x']] } }] }),
      '00',
      false,
    ],
  ])('%s compares as CloudFormation does, both orders', async (_label, build, given, expected) => {
    const operand = build({ Ref: 'S' });
    const { verdicts } = await evaluate(
      definition,
      { Left: { 'Fn::Equals': [operand, { Ref: 'S' }] }, Right: { 'Fn::Equals': [{ Ref: 'S' }, operand] } },
      extra,
      { S: given, T: '0' }
    );
    expect(verdicts).toEqual({ Left: expected, Right: expected });
  });

  it('the index reads as Fn::Select reads it: by its text beside a public list, by its number beside a withheld one', async () => {
    const supplied = { S: GIVEN, T: BOUND, I: '01' };
    const publicList = { 'Fn::Select': [{ Ref: 'I' }, ['', 'x']] };
    const { verdicts } = await evaluate(
      definition,
      { C: { 'Fn::Equals': [{ 'Fn::Join': ['', [publicList, { Ref: 'S' }]] }, `x${GIVEN}`] } },
      extra,
      supplied
    );
    // Beside a parent's parameters any supplied `I` may hold a secret too, so it reads as its number, as on main.
    expect(verdicts).toEqual({ C: arm === 'NoEcho' || arm === 'plain, at the top level' });

    const secret = await evaluate(
      definition,
      { C: { 'Fn::Equals': [{ 'Fn::Select': [{ Ref: 'I' }, [{ Ref: 'S' }, 'x']] }, 'x'] } },
      extra,
      supplied
    ).then(
      (outcome) => outcome.verdicts['C'],
      (error: Error) => error.name
    );
    // Beside a list a secret reaches, `01` is no position, as on main; CloudFormation reads it as 1.
    expect(secret).toBe(arm === 'plain, at the top level');
  });

  it('an index reading a held public Number beside a withheld list compares as main does', async () => {
    // CloudFormation reads P's text 0042 and picks 42; the bound reading picks S, whose number is 42.
    const picked = { 'Fn::Select': [{ 'Fn::FindInMap': ['At', { Ref: 'P' }, 'I'] }, [{ Ref: 'S' }, BOUND]] };
    const { verdicts } = await evaluate(
      definition,
      {
        Number: { 'Fn::Equals': [picked, BOUND] },
        NumberRight: { 'Fn::Equals': [BOUND, picked] },
        Text: { 'Fn::Equals': [picked, GIVEN] },
        TextRight: { 'Fn::Equals': [GIVEN, picked] },
      },
      extra,
      { S: GIVEN, T: BOUND, P: GIVEN }
    );
    expect(verdicts).toEqual({ Number: true, NumberRight: true, Text: false, TextRight: false });
  });

  it('an operand whose bound index reads a held Number takes both operands back to main', async () => {
    const text = { 'Fn::Select': [{ Ref: 'I' }, [{ Ref: 'S' }, 'x']] };
    const at = { 'Fn::FindInMap': ['At', { Ref: 'P' }, 'I'] };
    // CloudFormation picks member 1 by P's text 0042: GIVEN in the first list, W's 42 in the second.
    const first = { 'Fn::Select': [at, [{ Ref: 'W' }, GIVEN]] };
    const second = { 'Fn::Select': [at, [GIVEN, { Ref: 'W' }]] };
    const { verdicts } = await evaluate(
      definition,
      {
        First: { 'Fn::Equals': [text, first] },
        FirstRight: { 'Fn::Equals': [first, text] },
        Second: { 'Fn::Equals': [text, second] },
        SecondRight: { 'Fn::Equals': [second, text] },
      },
      extra,
      { S: GIVEN, T: BOUND, P: GIVEN, W: BOUND }
    );
    // A plain S never reaches the evaluator: main's bound index picks member 0, which this does not change.
    const picksFirst = arm === 'plain, at the top level';
    expect(verdicts).toEqual({
      First: !picksFirst,
      FirstRight: !picksFirst,
      Second: picksFirst,
      SecondRight: picksFirst,
    });
  });

  it.each([
    [GIVEN, true],
    [BOUND, false],
  ])('a literal index beside a bound index reading a held Number keeps main\'s text, W given %s', async (w, expected) => {
    const text = { 'Fn::Select': [0, [{ Ref: 'S' }, 'x']] };
    const other = { 'Fn::Select': [{ Ref: 'P' }, [{ Ref: 'W' }, 'x']] };
    const { verdicts } = await evaluate(
      definition,
      { Left: { 'Fn::Equals': [text, other] }, Right: { 'Fn::Equals': [other, text] } },
      extra,
      { S: GIVEN, T: BOUND, P: '00', W: w }
    );
    // Where any supplied parameter may hold a secret, P is withheld too: both sides keep main's numbers.
    const same = arm === 'NoEcho' || arm === 'plain, at the top level' ? expected : !expected;
    expect(verdicts).toEqual({ Left: same, Right: same });
  });

  it('a computed index in a default the lookup never takes keeps main\'s text', async () => {
    const lookup = {
      'Fn::FindInMap': ['Hit', { Ref: 'S' }, 'I', { DefaultValue: { 'Fn::Select': [{ Ref: 'Q' }, ['a', 'b']] } }],
    };
    const { verdicts } = await evaluate(
      definition,
      {
        Hit: { 'Fn::Equals': [lookup, 'hit'] },
        HitRight: { 'Fn::Equals': ['hit', lookup] },
        Miss: { 'Fn::Equals': [lookup, 'miss'] },
        MissRight: { 'Fn::Equals': ['miss', lookup] },
      },
      extra,
      { S: GIVEN, T: BOUND, Q: '0' }
    );
    expect(verdicts).toEqual({ Hit: true, HitRight: true, Miss: false, MissRight: false });
  });

  it('a refusal at a computed index waits for the one main raises first', async () => {
    const outOfRange = { 'Fn::Select': [{ Ref: 'P' }, [GIVEN, GIVEN]] };
    const missed = { 'Fn::Select': [{ 'Fn::FindInMap': ['At', { Ref: 'I' }, 'I'] }, ['0', { Ref: 'S' }]] };
    const error = await evaluate(
      definition,
      { C: { 'Fn::Equals': [outOfRange, missed] } },
      extra,
      { S: '00', T: BOUND, P: GIVEN, I: '01' }
    ).then(
      () => undefined,
      (thrown: Error) => thrown
    );
    expect(error?.name).toBe('SelectOutOfBoundsRefusalError');
  });

  it('a public index reads a held Number by its text, as Fn::Select reads it', async () => {
    // P's text 0042 keys row 1 (b); its number 42 would key row 0 (a).
    const picked = { 'Fn::Select': [{ 'Fn::FindInMap': ['At', { Ref: 'P' }, 'I'] }, ['a', 'b']] };
    const joined = { 'Fn::Join': ['', [picked, { Ref: 'S' }]] };
    const { verdicts } = await evaluate(
      definition,
      {
        Text: { 'Fn::Equals': [joined, `b${GIVEN}`] },
        TextRight: { 'Fn::Equals': [`b${GIVEN}`, joined] },
      },
      extra,
      { S: GIVEN, T: BOUND, P: GIVEN }
    );
    // Where any supplied parameter may hold a secret, P is withheld too: both sides keep main's numbers.
    const text = arm === 'NoEcho' || arm === 'plain, at the top level';
    expect(verdicts).toEqual({ Text: text, TextRight: text });
  });

  it('a List<Number> member at a computed index keeps its spelling beside a bare Ref of S', async () => {
    const member = { 'Fn::Select': [{ Ref: 'I' }, { Ref: 'L' }] };
    const { verdicts } = await evaluate(
      definition,
      {
        Left: { 'Fn::Equals': [member, { Ref: 'S' }] },
        Right: { 'Fn::Equals': [{ Ref: 'S' }, member] },
        Number: { 'Fn::Equals': [member, BOUND] },
      },
      extra,
      { S: GIVEN, T: BOUND, L: `${GIVEN}, 1` }
    );
    expect(verdicts).toEqual({ Left: true, Right: true, Number: false });
  });
});
