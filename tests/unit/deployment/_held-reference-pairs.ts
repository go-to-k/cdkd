/** Two values, each of any kind, in one create-only property. */
import { PUBLIC, SECRET, SECURE, SHORT, type Bag } from './_held-reference-harness.js';

export const KINDS = ['noEcho', 'response', 'secret', 'secure', 'ssmSecure', 'public', 'literal'] as const;
export type Kind = (typeof KINDS)[number];

/** What each kind holds, and what it holds after a real change. */
const HELD: Record<Kind, readonly [string, string]> = {
  noEcho: ['hidden-one', 'hidden-two'],
  response: ['answer-one', 'answer-two'],
  secret: [SECRET, SHORT],
  secure: [SECURE, '{{resolve:ssm:/app/secure-other:1}}'],
  ssmSecure: ['{{resolve:ssm-secure:/app/secure-key:1}}', '{{resolve:ssm-secure:/app/secure-key-other:1}}'],
  public: [PUBLIC, '{{resolve:ssm:/app/public-other:1}}'],
  literal: ['literal-one', 'literal-two'],
};

const b64 = (read: unknown): Bag => ({ 'Fn::Base64': read });
const join = (...reads: unknown[]): Bag => ({ 'Fn::Join': ['-', reads] });
const mapping = (a: unknown, b: unknown): Bag => ({
  Type: 'AWS::AutoScaling::LaunchConfiguration',
  Properties: { ImageId: 'ami-1', BlockDeviceMappings: [{ DeviceName: a, VirtualName: b }] },
});
const environment = (a: unknown, b: unknown): Bag => ({
  Type: 'AWS::ECS::TaskDefinition',
  Properties: {
    ContainerDefinitions: [
      { Name: 'c', Image: 'i', Environment: [{ Name: 'A', Value: a }, { Name: 'B', Value: b }] },
    ],
  },
});
const scalar = (value: unknown): Bag => ({
  Type: 'AWS::AutoScaling::LaunchConfiguration',
  Properties: { ImageId: 'ami-1', UserData: value },
});
const functionName = (value: unknown): Bag => ({
  Type: 'AWS::Lambda::Function',
  Properties: { Handler: 'i.h', FunctionName: value },
});

export const FORMS: Record<string, (a: unknown, b: unknown) => Bag> = {
  'two leaves': (a, b) => mapping(a, b),
  'two members': (a, b) => environment(a, b),
  'base64 of one leaf': (a, b) => mapping(b64(a), b),
  'base64 of one member': (a, b) => environment(b64(a), b),
  'base64 of both leaves': (a, b) => mapping(b64(a), b64(b)),
  joined: (a, b) => scalar(join(a, b)),
  'joined name': (a, b) => functionName(join(a, b)),
  'base64 of the joined text': (a, b) => scalar(b64(join(a, b))),
  'joined with the base64 of one': (a, b) => scalar(join(b64(a), b)),
  'joined name with the base64 of one': (a, b) => functionName(join(b64(a), b)),
  'one text': () => scalar({ Ref: 'Both' }),
  'one text as a name': () => functionName({ Ref: 'Both' }),
  'one text in a leaf': () => mapping({ Ref: 'Both' }, 'x'),
  'base64 of one text': () => scalar(b64({ Ref: 'Both' })),
  'one text beside a leaf': (a) => mapping({ Ref: 'Both' }, a),
};
export const LEVELS = [
  'the stack',
  'a child with a default',
  'a child given it',
  'a child given a mapping',
  'a grandchild given it',
] as const;

export interface Pair {
  form: string;
  a: Kind;
  b: Kind;
  level: (typeof LEVELS)[number];
  reported: boolean;
  usable: boolean;
}

/** One text holds references; a NoEcho value has no text to join. */
const possible = (p: Pick<Pair, 'form' | 'a' | 'b'>): boolean =>
  !p.form.includes('one text') || ![p.a, p.b].some((kind) => kind === 'noEcho' || kind === 'response');

export const PAIRS: Pair[] = Object.keys(FORMS).flatMap((form) =>
  KINDS.flatMap((a) =>
    KINDS.flatMap((b) =>
      LEVELS.flatMap((level) =>
        [true, false].flatMap((reported) =>
          [true, false].flatMap((usable) =>
            possible({ form, a, b }) ? [{ form, a, b, level, reported, usable }] : []
          )
        )
      )
    )
  )
);

/** One row of each form and pair of kinds; the levels, readback and MAC key take turns. */
export const SAMPLE: Pair[] = PAIRS.filter((p, at) => {
  const turn = Object.keys(FORMS).indexOf(p.form) + KINDS.indexOf(p.a) + 2 * KINDS.indexOf(p.b);
  return at % 20 === (turn * 7) % 20;
});

export const keyOf = (p: Pair): string =>
  p.form.includes('leaf') || p.form.includes('leaves')
    ? 'BlockDeviceMappings'
    : p.form.includes('member')
      ? 'ContainerDefinitions'
      : p.form.includes('name')
        ? 'FunctionName'
        : 'UserData';

/** `literal`: the parameter now holds the value itself; `twin`: another reference with that value. */
export type Moved = '' | 'a' | 'b' | 'a literal' | 'b literal' | 'a twin' | 'b twin';
const SAME_VALUE: Partial<Record<Kind, { literal: string; twin: string }>> = {
  secret: {
    literal: 'plain-secret-value',
    twin: '{{resolve:secretsmanager:app-twin:SecretString:long::}}',
  },
  secure: { literal: 'plain-secure-value', twin: '{{resolve:ssm:/app/secure-twin:1}}' },
  ssmSecure: { literal: 'key-plain-secure-value', twin: '{{resolve:ssm-secure:/app/secure-key-twin:1}}' },
  public: { literal: 'public-text', twin: '{{resolve:ssm:/app/public-twin:1}}' },
};
export const holdsAReference = (kind: Kind): boolean => SAME_VALUE[kind] !== undefined;

export function pairTemplate(
  nested: (template: Bag, parameters?: Bag) => Bag,
  p: Pair,
  moved: Moved = ''
): Bag {
  const [which, to] = moved.split(' ') as ['' | 'a' | 'b', 'literal' | 'twin' | undefined];
  const held = (name: 'a' | 'b'): string =>
    which !== name ? HELD[p[name]][0] : to === undefined ? HELD[p[name]][1] : SAME_VALUE[p[name]]![to];
  const a = held('a');
  const b = held('b');
  const type = (kind: Kind | 'both', value?: string): Bag => ({
    Type: 'String',
    ...(kind === 'noEcho' && { NoEcho: true }),
    ...(value !== undefined && { Default: value }),
  });
  const both = `a ${a} b ${b}`;
  const Parameters = { A: type(p.a, a), B: type(p.b, b), Both: type('both', both) };
  const readOf = (kind: Kind, name: string): unknown =>
    kind === 'response' ? { 'Fn::GetAtt': [`Source${name}`, 'Secret'] } : { Ref: name };
  const F = FORMS[p.form]!(readOf(p.a, 'A'), readOf(p.b, 'B'));
  const source = (name: string, kind: Kind, Secret: string): Bag =>
    kind !== 'response' ? {} : { [`Source${name}`]: { Type: 'Custom::Source', Properties: { Secret } } };
  const Resources = { ...source('A', p.a, a), ...source('B', p.b, b), F };
  const own = { Parameters, Resources };
  if (p.level === 'the stack') return own;
  if (p.level === 'a child with a default') return { Resources: { C: nested(own) } };
  const given = { A: type(p.a), B: type(p.b), Both: type('both') };
  const child = { Parameters: given, Resources };
  const passed = { A: { Ref: 'A' }, B: { Ref: 'B' }, Both: { Ref: 'Both' } };
  if (p.level === 'a grandchild given it') {
    const middle = { Parameters: given, Resources: { D: nested(child, passed) } };
    return { Parameters, Resources: { C: nested(middle, passed) } };
  }
  if (p.level === 'a child given it') return { Parameters, Resources: { C: nested(child, passed) } };
  const entry = { ...(p.a !== 'noEcho' && { A: a }), ...(p.b !== 'noEcho' && { B: b }), Both: both };
  const found = Object.fromEntries(
    Object.keys(entry).map((name) => [name, { 'Fn::FindInMap': ['M', 'K', name] }])
  );
  return {
    Parameters,
    Mappings: { M: { K: entry } },
    Resources: { C: nested(child, { ...passed, ...found }) },
  };
}
