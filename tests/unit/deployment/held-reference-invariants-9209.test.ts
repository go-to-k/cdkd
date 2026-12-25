/**
 * What holds after any deploy, whatever a property reads: the next deploy of the same template
 * sends nothing, says nothing untrue and has an empty diff; a rotated secret alone is no change;
 * and `cdkd diff` lists every replacement that the deploy then makes.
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

import { aws, kms, resetDoubles } from './_held-reference-doubles.js';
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

/** No cdkd reads the masked output of a nested stack that does not run again. */
const UNREADABLE = /holds only the redaction mask for this output/;
const TEXT_AT_AWS = /AWS (?:may hold|holds) the text/;

const OUTPUTS = ['given an output of a sibling', 'an output of a child'];

/** The diff lists a value that it cannot compare, as it did before; the deploy then sends nothing. */
const shownUnproven = (form: Form, text: string, level: string, move: string): boolean =>
  text !== 'public' &&
  (level === 'given its base64' ||
    OUTPUTS.includes(level) ||
    (form === FORMS['a selected part'] && move === 'another reference'));

beforeEach(resetDoubles);

describe.each(MOVES)('%s', (move) => {
  it.each(rows)('%s', async (_name, { form, text, level, usable }) => {
    kms.usable = usable;
    aws.secret = { long: 'plain-secret-value', short: 'q7' };
    const [held, other, value] = TEXTS[text]!;
    const w = new World([]);
    const at = (inputs: Inputs): Bag => LEVELS[level]!(w, form, inputs);
    const run = async (inputs: Inputs) => {
      const shown = (await w.diff(at(inputs))).changed.filter((id) => id.endsWith('/F'));
      const failure = await w.deploy(at(inputs));
      let error = failure as Error | undefined;
      while (error?.cause) error = error.cause as Error;
      return {
        shown,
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
    if (second.sent.includes('create')) expect(second.shown).toHaveLength(1);
    if (move === 'nothing' || move === 'rotation') {
      // An output counts as its value, so its rotation is a change, which the diff lists.
      const listed = move === 'rotation' && OUTPUTS.includes(level) && second.shown.length > 0;
      if (!UNREADABLE.test(second.error) && !listed) {
        expect(second).toMatchObject({ error: '', sent: [] });
      }
    }

    // As before, a reader gets the new reference of a sibling's output one deploy later, or not.
    const late = OUTPUTS.includes(level) && move === 'another reference';
    const expectRight = async (): Promise<void> => {
      const right = new World([]);
      expect(await right.deploy(LEVELS[level]!(right, form, to))).toBeUndefined();
      expect(w.live.get('F')).toEqual(right.live.get('F'));
    };
    if (move !== 'rotation' && second.error === '' && !late) await expectRight();

    const third = await run(to);
    expect(third.lines).not.toMatch(TEXT_AT_AWS);
    // The update that a database cannot take fails again.
    if (UNREADABLE.test(third.error) || second.error !== '') return;
    if (late && level === 'an output of a child' && form.key === 'FunctionName') await expectRight();
    expect(third).toMatchObject({ error: '', sent: [] });
    if (!shownUnproven(form, text, level, move)) expect(third.shown).toEqual([]);
  });
});
