/**
 * What holds after any deploy, whatever a property reads: the next deploy of the same template
 * sends nothing, says nothing untrue and has an empty diff; a rotated secret alone is sent where the
 * older cdkd sends it; and `cdkd diff` lists every replacement that the deploy then makes.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-secrets-manager', async (actual) =>
  (await import('./_held-reference-doubles.js')).secretsManagerModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { aws, kms, logged, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { warnings, World } from './_held-reference-world.js';

const secret = (field: string): string => `{{resolve:secretsmanager:app:SecretString:${field}::}}`;
const PUBLIC = '{{resolve:ssm:/app/public:1}}';
const OTHER_PUBLIC = '{{resolve:ssm:/app/other-public:1}}';
const script = (value: string): string => `#!/bin/bash\nexport PW=${value}\n`;

/** What the parameter holds: at first, after it is pointed elsewhere, and as its own value. */
const TEXTS: Record<string, readonly [string, string, string]> = {
  secret: [secret('long'), secret('short'), 'plain-secret-value'],
  public: [PUBLIC, OTHER_PUBLIC, 'public-text'],
  mixed: [
    `a ${secret('long')} b ${PUBLIC}`,
    `a ${secret('long')} b ${OTHER_PUBLIC}`,
    'a plain-secret-value b public-text',
  ],
  'short and mixed': [
    `${PUBLIC}-${secret('short')}`,
    `${OTHER_PUBLIC}-${secret('short')}`,
    'public-text-q7',
  ],
  script: [script(secret('long')), script(secret('short')), script('plain-secret-value')],
};

const X = { Ref: 'X' };
const Y = { Ref: 'Y' };
const Q = { Ref: 'Q' };
const Z = { Ref: 'Z' };
const ENTRY = { 'Fn::FindInMap': ['M', 'a', 'b'] };
const base64 = (value: unknown): Bag => ({ 'Fn::Base64': value });
const container = (...values: unknown[]): unknown => [
  { Name: 'c', Image: 'i', Environment: values.map((Value, i) => ({ Name: `E${i}`, Value })) },
];

interface Form {
  type: string;
  key: string;
  value: unknown;
  more?: Bag;
  /** Reads a `NoEcho` parameter as well. */
  noEcho?: true;
}
const FORMS: Record<string, Form> = {
  'beside a NoEcho value': {
    type: 'AWS::ECS::TaskDefinition',
    key: 'ContainerDefinitions',
    value: container(X, Y, Q),
    noEcho: true,
  },
  alone: {
    type: 'AWS::ECS::TaskDefinition',
    key: 'ContainerDefinitions',
    value: container(base64(Y), Q),
  },
  'joined with a NoEcho value': {
    type: 'AWS::Lambda::Function',
    key: 'FunctionName',
    value: { 'Fn::Join': ['-', [X, base64(Y), Q]] },
    more: { Handler: 'i.h' },
    noEcho: true,
  },
  'joined with a NoEcho value and another reference': {
    type: 'AWS::Lambda::Function',
    key: 'FunctionName',
    value: { 'Fn::Join': ['-', [X, base64(Y), Q, Z]] },
    more: { Handler: 'i.h' },
    noEcho: true,
  },
  'a selected part': {
    type: 'AWS::AutoScaling::LaunchConfiguration',
    key: 'UserData',
    value: { 'Fn::Select': [1, { 'Fn::Split': ['|', { 'Fn::Sub': 'z|${Y}|${Q}' }] }] },
    more: { ImageId: 'ami-1' },
  },
  'a name that cannot be replaced': {
    type: 'AWS::RDS::DBInstance',
    key: 'MasterUsername',
    value: Y,
  },
  'changed in place beside a NoEcho value': {
    type: 'AWS::Lambda::Function',
    key: 'Environment',
    value: { Variables: { A: X, B: base64(Y), C: Q, D: Y } },
    more: { Handler: 'i.h' },
    noEcho: true,
  },
};

interface Inputs {
  held: string;
  other: string;
}
const NAMES = {
  X: { Type: 'String', NoEcho: true },
  Y: { Type: 'String' },
  Q: { Type: 'String' },
  Z: { Type: 'String' },
};
const pass = (y: unknown): Bag => ({ X, Y: y, Q, Z });
const outputOf = (w: World): Bag => ({
  A: w.nested(
    {
      Parameters: { Y: { Type: 'String' } },
      Resources: { W: { Type: 'AWS::CloudFormation::WaitConditionHandle', Properties: {} } },
      Outputs: { YO: { Value: Y } },
    },
    { Y }
  ),
});
const YO = { 'Fn::GetAtt': ['A', 'Outputs.YO'] };

const LEVELS: Record<string, (w: World, form: Form, inputs: Inputs) => Bag> = Object.fromEntries(
  Object.entries({
    given: (w: World, own: Bag) => ({ C: w.nested({ Parameters: NAMES, ...own }, pass(Y)) }),
    'given its base64': (w: World, own: Bag) => ({
      C: w.nested({ Parameters: NAMES, ...own }, pass(base64(Y))),
    }),
    'given the base64 of a mapping entry': (w: World, own: Bag) => ({
      C: w.nested({ Parameters: NAMES, ...own }, pass(base64(ENTRY))),
    }),
    'given a mapping entry': (w: World, own: Bag) => ({
      C: w.nested({ Parameters: NAMES, ...own }, pass(ENTRY)),
    }),
    'given on by a child': (w: World, own: Bag) => ({
      C: w.nested(
        {
          Parameters: NAMES,
          Resources: { D: w.nested({ Parameters: NAMES, ...own }, pass(Y)) },
        },
        pass(ENTRY)
      ),
    }),
    'given on twice': (w: World, own: Bag) => ({
      C: w.nested(
        {
          Parameters: NAMES,
          Resources: {
            D: w.nested(
              {
                Parameters: NAMES,
                Resources: { E: w.nested({ Parameters: NAMES, ...own }, pass(Y)) },
              },
              pass(Y)
            ),
          },
        },
        pass(Y)
      ),
    }),
    'given an output of a sibling': (w: World, own: Bag) => ({
      ...outputOf(w),
      C: w.nested({ Parameters: NAMES, ...own }, pass(YO)),
    }),
    'its own': (_w: World, own: Bag) => own['Resources'] as Bag,
    'an output of a child': (w: World, own: Bag) => ({
      ...outputOf(w),
      ...JSON.parse(JSON.stringify(own['Resources']).replaceAll(JSON.stringify(Y), JSON.stringify(YO))),
    }),
  }).map(([name, resources]) => [
    name,
    (w: World, { type, key, value, more }: Form, { held, other }: Inputs): Bag => ({
      Parameters: {
        X: { Type: 'String', NoEcho: true, Default: 'hidden-one' },
        Y: { Type: 'String', Default: held },
        Q: { Type: 'String', Default: other },
        Z: { Type: 'String', Default: PUBLIC },
      },
      Mappings: { M: { a: { b: held } } },
      Resources: resources(w, {
        Resources: { F: { Type: type, Properties: { ...more, [key]: value } } },
      }),
    }),
  ])
);

const MOVES = ['nothing', 'another reference', 'its own value', 'a value beside it', 'rotation'];
type Rows = Array<[string, { form: Form; text: string; level: string; usable: boolean }]>;
const rows: Rows = Object.entries(FORMS).flatMap(([name, form]) =>
  Object.keys(TEXTS).flatMap((text) =>
    Object.keys(LEVELS).flatMap((level) =>
      (form.noEcho ? [true, false] : [true]).map((usable): Rows[number] => [
        `${name}, ${text}, ${level}, key ${usable}`,
        { form, text, level, usable },
      ])
    )
  )
);

/**
 * What the older cdkd sends after a rotation, one letter per level: `n`othing, `r`eplaces,
 * `u`pdates; `t` nothing, as it sent the text of the reference, which did not change. In capitals
 * where its diff lists the resource. `!` where its own deploy fails.
 */
const ROTATED: Record<string, Record<string, string>> = {
  'beside a NoEcho value': { secret: 'tTTtttNtr', public: 'tTTtttntn', mixed: 'tTTttt!t!', 'short and mixed': 'tTTttt!t!', script: 'tTTttt!t!' },
  'alone': { secret: 'TTTTTTrTn', public: 'TTTTTTnTn', mixed: 'TTTTTT!T!', 'short and mixed': 'TTTTTT!T!', script: 'TTTTTT!T!' },
  'joined with a NoEcho value': { secret: 'ttttttrtr', public: 'ttttttntn', mixed: 'tttttt!t!', 'short and mixed': 'tttttt!t!', script: 'tttttt!t!' },
  'joined with a NoEcho value and another reference': { secret: 'ttttttrtr', public: 'ttttttntn', mixed: 'tttttt!t!', 'short and mixed': 'tttttt!t!', script: 'tttttt!t!' },
  'a selected part': { secret: 'NTTNNNRNN', public: 'nTTnnnnnn', mixed: 'NTTNNN!NN', 'short and mixed': 'NTTNNN!NN', script: 'NTTNNN!NN' },
  'a name that cannot be replaced': { secret: 'tTTttt!tn', public: 'tTTtttntn', mixed: 'tTTttt!tN', 'short and mixed': 'tTTttt!tN', script: 'tTTttt!tN' },
  'changed in place beside a NoEcho value': { secret: 'TTTTTTNTu', public: 'TTTTTTnTn', mixed: 'TTTTTT!T!', 'short and mixed': 'TTTTTT!T!', script: 'TTTTTT!T!' },
};
const OPS: Record<string, string[]> = { n: [], t: [], r: ['create'], u: ['update'] };

const REFUSED = /^F .* requires replacement .* MasterUsername.* stateful resource/;
/** The diff says that it cannot compare a hidden value, which the deploy then does. */
const NOTED = /read a NoEcho parameter, whose value state holds only as \*\*\*/;
const TEXT_AT_AWS = /AWS (?:may hold|holds) the text/;

/**
 * The older cdkd records such a text of a child's output as `***`, and so must this one: a record
 * that names it would replace the resource of every older record.
 */
const hiddenOutput = (form: Form, text: string, level: string): boolean => {
  if (text === 'public' || form.key === 'FunctionName' || form === FORMS['alone']) return false;
  if (level === 'given an output of a sibling') return true;
  return level === 'an output of a child' && text !== 'secret' && form !== FORMS['a selected part'];
};
/**
 * The diff lists the new reference and the deploy does not send it, as before (or, where the older
 * one cannot deploy twice, as its first deploy does).
 */
const neverSent = (form: Form, text: string, level: string, move: string): boolean => {
  if (move !== 'another reference' || text === 'public') return false;
  // Such an output is shown to hold its secret as a whole reference, which its reader's record names.
  const shown = level === 'an output of a child' || level === 'given an output of a sibling';
  if (shown && (text === 'secret' || text === 'script')) return false;
  if (level === 'an output of a child' && form === FORMS['alone']) return true;
  const refuses =
    form === FORMS['a name that cannot be replaced'] && level === 'given an output of a sibling';
  return hiddenOutput(form, text, level) && form !== FORMS['a selected part'] && !refuses;
};

/** The diff lists a value that it cannot compare, as it did before; the deploy then sends nothing. */
const shownUnproven = (form: Form, text: string, level: string, move: string): boolean =>
  text !== 'public' &&
  (hiddenOutput(form, text, level) ||
    level === 'given its base64' ||
    level === 'given the base64 of a mapping entry' ||
    (form === FORMS['a selected part'] &&
      level.startsWith('given on') &&
      (text === 'short and mixed' || move === 'another reference')));

beforeEach(resetDoubles);

describe.each(MOVES)('%s', (move) => {
  it.each(rows)('%s', async (name, { form, text, level, usable }) => {
    kms.usable = usable;
    aws.secret = { long: 'plain-secret-value', short: 'q7' };
    const [held, other, value] = TEXTS[text]!;
    const w = new World([]);
    const at = (inputs: Inputs): Bag => LEVELS[level]!(w, form, inputs);
    const run = async (inputs: Inputs) => {
      const shown = (await w.diff(at(inputs))).changed.filter((id) => id.endsWith('/F'));
      const noted = logged.printed.some((line) => NOTED.test(line));
      const failure = await w.deploy(at(inputs));
      let error = failure as Error | undefined;
      while (error?.cause) error = error.cause as Error;
      return {
        shown,
        noted,
        error: error?.message ?? '',
        sent: w.sent.filter((s) => s.id === 'F').map((s) => s.op),
        lines: warnings().join('\n'),
      };
    };

    const first = await run({ held, other: 'lit-one' });
    expect(first.error).toBe('');
    expect(first.sent).toEqual(['create']);
    expect(first.lines).not.toMatch(TEXT_AT_AWS);

    if (move === 'rotation') {
      aws.secret = { long: 'rotated-secret', short: 'q8' };
    }
    const to: Inputs = {
      held: move === 'another reference' ? other : move === 'its own value' ? value : held,
      other: move === 'a value beside it' ? 'lit-two' : 'lit-one',
    };
    const second = await run(to);
    expect(second.lines).not.toMatch(TEXT_AT_AWS);
    // The diff reads no secret, so it takes an unchanged reference to stand for the same value.
    const unlisted =
      move === 'rotation' &&
      (form === FORMS['alone'] || (form === FORMS['a selected part'] && text === 'script')) &&
      level === 'given an output of a sibling';
    if (second.sent.includes('create') && !second.noted && !unlisted) {
      expect(second.shown).toHaveLength(1);
    }
    const unsent = neverSent(form, text, level, move);
    // Only a database refuses its replacement, and only where its value changed.
    const refused =
      form === FORMS['a name that cannot be replaced'] &&
      ((move === 'another reference' && !unsent) ||
        (move === 'its own value' && text !== 'public') ||
        (move === 'rotation' && text !== 'public' && level === 'given an output of a sibling'));
    if (refused) {
      expect(second.error).toMatch(REFUSED);
      expect(second.sent).toEqual([]);
    } else {
      expect(second.error).toBe('');
      if (move === 'nothing') expect(second.sent).toEqual([]);
      if (move === 'rotation') {
        const code = ROTATED[name.split(', ')[0]!]![text]![Object.keys(LEVELS).indexOf(level)]!;
        const before = OPS[code.toLowerCase()];
        const listed = code !== code.toLowerCase();
        if (code.toLowerCase() === 't') {
          // Without a key nothing proves the hidden value beside it unchanged.
          if (!form.noEcho || usable) expect(second.sent).toEqual([]);
        } else if (before !== undefined) {
          expect(second.sent).toEqual(before);
          if (listed === before.length > 0 && !second.noted) {
            expect(second.shown).toHaveLength(before.length);
          }
        }
        if (second.sent.length > 0) {
          const right = new World([]);
          expect(await right.deploy(at(to))).toBeUndefined();
          expect(w.live.get('F')).toEqual(right.live.get('F'));
        }
      } else {
        const right = new World([]);
        expect(await right.deploy(LEVELS[level]!(right, form, to))).toBeUndefined();
        if (unsent) {
          expect(second.sent).toEqual([]);
          expect(second.shown).toHaveLength(1);
          expect(w.live.get('F')).not.toEqual(right.live.get('F'));
        } else expect(w.live.get('F')).toEqual(right.live.get('F'));
      }
    }

    const third = await run(to);
    expect(third.lines).not.toMatch(TEXT_AT_AWS);
    expect(third.sent).toEqual([]);
    if (refused) return expect(third.error).toMatch(REFUSED);
    expect(third.error).toBe('');
    if (!shownUnproven(form, text, level, move)) expect(third.shown).toEqual([]);
  });
});
