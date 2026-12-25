/** Held references in one create-only property: every way to write it, at every distance. */
import { PUBLIC, SECRET, SECURE, SHORT, SSM_SECURE, type Bag } from './_held-reference-harness.js';

const TWIN = '{{resolve:secretsmanager:app:SecretString:twin::}}';
const SHORT_TWIN = '{{resolve:secretsmanager:app:SecretString:shorttwin::}}';
/** Too short for a mask by its value; its characters are in no hash and no encoded text. */
export const SHORT_VALUE = 'q~7';
const OTHER_PUBLIC = '{{resolve:ssm:/app/other-public:1}}';
const script = (value: string): string => `#!/bin/bash\nexport PW=${value}\n`;
const mixed = (secret: string, open: string): string => `a ${secret} b ${open}`;

/** What `Y` holds: at first, and after each edit of it. */
export const TEXTS: Record<string, Record<'same' | 'y' | 'yval' | 'twin', string>> = {
  secret: { same: SECRET, y: SHORT, yval: 'plain-secret-value', twin: TWIN },
  public: {
    same: PUBLIC,
    y: OTHER_PUBLIC,
    yval: 'public-text',
    twin: '{{resolve:ssm:/app/public-twin:1}}',
  },
  mixed: {
    same: mixed(SECRET, PUBLIC),
    y: mixed(SECRET, OTHER_PUBLIC),
    yval: mixed('plain-secret-value', 'public-text'),
    twin: mixed(TWIN, PUBLIC),
  },
  secure: { same: SECURE, y: SHORT, yval: 'plain-secure-value', twin: SSM_SECURE },
  script: {
    same: script(SECRET),
    y: script(SHORT),
    yval: script('plain-secret-value'),
    twin: script(TWIN),
  },
  short: { same: SHORT, y: SECRET, yval: SHORT_VALUE, twin: SHORT_TWIN },
  shortmixed: {
    same: mixed(SHORT, PUBLIC),
    y: mixed(SHORT, OTHER_PUBLIC),
    yval: mixed(SHORT_VALUE, 'public-text'),
    twin: mixed(SHORT_TWIN, PUBLIC),
  },
};

const b64 = (read: unknown): Bag => ({ 'Fn::Base64': read });
const join = (...reads: unknown[]): Bag => ({ 'Fn::Join': ['-', reads] });
const X = { Ref: 'X' };
const Y = { Ref: 'Y' };
const Q = { Ref: 'Q' };
const MAPPED = { 'Fn::FindInMap': ['M', 'a', 'b'] };

type Form = [type: string, key: string, value: unknown];
const task = (...values: unknown[]): Form => [
  'AWS::ECS::TaskDefinition',
  'ContainerDefinitions',
  [
    {
      Name: 'c',
      Image: 'i',
      Environment: values.map((Value, i) => ({ Name: `E${i}`, Value })),
    },
  ],
];
const named = (value: unknown): Form => ['AWS::Lambda::Function', 'FunctionName', value];
const launch = (key: string, value: unknown): Form => [
  'AWS::AutoScaling::LaunchConfiguration',
  key,
  value,
];

/** `X` is a NoEcho value, `Y` holds the reference, `Q` a literal. */
export const FORMS: Record<string, Form> = {
  tdXYQ: task(X, Y, Q),
  tdXbYQ: task(X, b64(Y), Q),
  tdYQ: task(Y, Q),
  tdbYMQ: task(b64(Y), MAPPED, Q),
  fnY: named(Y),
  fnXbY: named(join(X, b64(Y))),
  fnXbYQ: named(join(X, b64(Y), Q)),
  fnbYQ: named(join(b64(Y), Q)),
  fnXYQ: named(join(X, Y, Q)),
  udbY: launch('UserData', b64(Y)),
  udbSub: launch('UserData', b64({ 'Fn::Sub': '${X} ${Y} ${Q}' })),
  udY: launch('UserData', Y),
  udSel: launch('UserData', {
    'Fn::Select': [1, { 'Fn::Split': ['|', { 'Fn::Sub': 'z|${Y}|${Q}' }] }],
  }),
  udIf: launch('UserData', { 'Fn::If': ['Yes', b64(Y), Q] }),
  bdm: launch('BlockDeviceMappings', [{ DeviceName: Y, VirtualName: Q }]),
  bdmb: launch('BlockDeviceMappings', [{ DeviceName: b64(Y), VirtualName: X }]),
  rds: ['AWS::RDS::DBInstance', 'MasterUsername', Y],
  rdsj: ['AWS::RDS::DBInstance', 'MasterUsername', join(Y, Q)],
  lenv: ['AWS::Lambda::Function', 'Environment', { Variables: { A: X, B: b64(Y), C: Q, D: Y } }],
  ecb: ['AWS::EC2::Instance', 'UserData', b64(Y)],
  sg: launch('SecurityGroups', { 'Fn::Split': [',', { 'Fn::Sub': '${Y},${Q}' }] }),
};
/** Changed in place: the first deploy sends the value. */
export const IN_PLACE: ReadonlySet<string> = new Set(['lenv', 'ecb']);

export const LEVELS = [
  'given',
  'givenmap',
  'two',
  'twomap',
  'twomid',
  'givenb64',
  'givenjoin',
  'givenif',
  'childown',
  'top',
  'sib',
  'outread',
] as const;
/** Read through the output of a sibling: the diff cannot tell what it will be after the deploy. */
export const THROUGH_AN_OUTPUT: ReadonlySet<string> = new Set(['sib', 'outread']);

export interface Row {
  form: string;
  text: string;
  level: (typeof LEVELS)[number];
  reported: boolean;
  usable: boolean;
}

/** A third of the forms, texts and levels; the readback and the MAC key take turns. */
const SPREAD: Row[] = Object.keys(FORMS).flatMap((form, f) =>
  Object.keys(TEXTS).flatMap((text, t) =>
    LEVELS.flatMap((level, l) => {
      const turn = (f + 2 * t + l) % 4;
      return (f + t + l) % 3 === 0
        ? [{ form, text, level, reported: turn < 2, usable: turn % 2 === 0 }]
        : [];
    })
  )
);

/** Only the comparison inside the update finds these unchanged: the older plan showed a change. */
const PLANNED = [true, false].map((on): Row => ({
  form: 'tdbYMQ',
  text: 'mixed',
  level: 'outread',
  reported: on,
  usable: on,
}));

export const SAMPLE: Row[] = [...SPREAD, ...PLANNED];

export type Move = 'same' | 'x' | 'y' | 'yval' | 'twin' | 'q';

export function levelTemplate(
  nested: (template: Bag, parameters?: Bag) => Bag,
  { form, text, level }: Row,
  move: Move = 'same'
): Bag {
  const texts = TEXTS[text]!;
  const held = move === 'x' || move === 'q' ? texts.same : texts[move];
  const own = {
    X: { Type: 'String', NoEcho: true, Default: move === 'x' ? 'hidden-two' : 'hidden-one' },
    Y: { Type: 'String', Default: held },
    Q: { Type: 'String', Default: move === 'q' ? 'lit-two' : 'lit-one' },
  };
  const given = {
    X: { Type: 'String', NoEcho: true },
    Y: { Type: 'String' },
    Q: { Type: 'String' },
  };
  const Mappings = { M: { a: { b: held } } };
  const Conditions = { Yes: { 'Fn::Equals': ['1', '1'] } };
  const [Type, key, value] = FORMS[form]!;
  const required = Type.includes('Lambda')
    ? { Handler: 'i.h' }
    : Type.includes('Launch')
      ? { ImageId: 'ami-1' }
      : {};
  const reading = (of: unknown): Bag => ({ F: { Type, Properties: { ...required, [key]: of } } });
  const top = { Parameters: own, Mappings, Conditions, Resources: reading(value) };
  const child = { Parameters: given, Mappings, Conditions, Resources: reading(value) };
  const pass = (y: unknown): Bag => ({ X, Y: y, Q });
  const give = (y: unknown): Bag => ({
    Parameters: own,
    Mappings,
    Conditions,
    Resources: { C: nested(child, pass(y)) },
  });
  const through = (inner: unknown, outer: unknown): Bag => {
    const middle = {
      Parameters: given,
      Mappings,
      Resources: { D: nested(child, pass(inner)) },
    };
    return { Parameters: own, Mappings, Resources: { C: nested(middle, pass(outer)) } };
  };
  const answer = { 'Fn::GetAtt': ['A', 'Outputs.YO'] };
  const sibling = (): Bag =>
    nested(
      {
        Parameters: { Y: { Type: 'String' } },
        Resources: { W: { Type: 'AWS::CloudFormation::WaitConditionHandle', Properties: {} } },
        Outputs: { YO: { Value: Y } },
      },
      { Y }
    );
  switch (level) {
    case 'top':
      return top;
    case 'childown':
      return { Resources: { C: nested(top) } };
    case 'given':
      return give(Y);
    case 'givenmap':
      return give(MAPPED);
    case 'givenjoin':
      return give({ 'Fn::Sub': 'p-${Y}' });
    case 'givenb64':
      return give(b64(Y));
    case 'givenif':
      return give({ 'Fn::If': ['Yes', MAPPED, Q] });
    case 'two':
      return through(Y, Y);
    case 'twomap':
      return through(Y, MAPPED);
    case 'twomid':
      return through(MAPPED, Y);
    case 'sib':
      return { Parameters: own, Resources: { A: sibling(), C: nested(child, pass(answer)) } };
    case 'outread': {
      const read = JSON.stringify(value)
        .replaceAll('{"Ref":"Y"}', JSON.stringify(answer))
        .replaceAll('${Y}', '${A.Outputs.YO}');
      return { ...top, Resources: { A: sibling(), ...reading(JSON.parse(read)) } };
    }
  }
}
