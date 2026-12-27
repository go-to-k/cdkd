/** The app the twins deploy: every shape an app gives an opaque secret, at every hop. */
import { HANDLER, SERVICE, type Json } from './_secret-twin-world.js';

const CONNECTION = ['db://app:', '@host/main'] as const;

export interface Shape {
  readonly node: (secret: unknown) => unknown;
  readonly value: (secret: string) => string;
}
const joined = (v: string): string => CONNECTION.join(v);

/** The `Fn::Sub` text that names the secret itself; undefined where only a variable can. */
function placeholder(secret: unknown): string | undefined {
  if (typeof secret === 'string') return secret;
  const { Ref, 'Fn::GetAtt': attribute } = secret as { Ref?: string; 'Fn::GetAtt'?: string[] };
  const name = Ref ?? attribute?.join('.');
  return name === undefined ? undefined : `\${${name}}`;
}
const subVariable = (secret: unknown): Json => ({
  'Fn::Sub': [`${CONNECTION[0]}\${V}${CONNECTION[1]}`, { V: secret }],
});

/** Per dispatched intrinsic: the shapes that apply it to an opaque secret, or why there is none. */
export const INTRINSICS: Readonly<Record<string, Readonly<Record<string, Shape>> | string>> = {
  Ref: { whole: { node: (s) => s, value: (v) => v } },
  'Fn::GetAtt': 'a source: the custom resource answer',
  'Fn::ImportValue': 'a hop: the reader stack',
  'Fn::GetStackOutput': 'a hop: the reader stack',
  'Fn::Join': { join: { node: (s) => ({ 'Fn::Join': ['', [CONNECTION[0], s, CONNECTION[1]]] }), value: joined } },
  'Fn::Sub': {
    sub: { node: subVariable, value: joined },
    subDirect: {
      node: (s) => {
        const text = placeholder(s);
        return text === undefined ? subVariable(s) : { 'Fn::Sub': CONNECTION.join(text) };
      },
      value: joined,
    },
  },
  'Fn::Select': {
    selected: { node: (s) => ({ 'Fn::Select': ['1', ['none', s]] }), value: (v) => v },
  },
  'Fn::Base64': {
    base64: { node: (s) => ({ 'Fn::Base64': s }), value: (v) => Buffer.from(v).toString('base64') },
    userData: {
      node: (s) => ({ 'Fn::Base64': { 'Fn::Join': ['', ['#!/bin/sh\nlogin ', s, '\n']] } }),
      value: (v) => Buffer.from(`#!/bin/sh\nlogin ${v}\n`).toString('base64'),
    },
  },
  'Fn::If': {
    chosen: { node: (s) => ({ 'Fn::If': ['Yes', s, 'none'] }), value: (v) => v },
    chosenElse: {
      node: (s) => ({ 'Fn::If': ['No', 'none', { 'Fn::Join': ['', ['p-', s]] }] }),
      value: (v) => `p-${v}`,
    },
  },
  'Fn::Equals': 'in Conditions: whether the parameter is empty',
  'Fn::Not': 'in Conditions: whether the parameter is empty',
  'Fn::And': 'in Conditions: whether the parameter is empty',
  'Fn::Or': 'in Conditions: whether the parameter is empty',
  Condition: 'in Conditions: whether the parameter is empty',
  'Fn::Split': 'cuts the secret at a delimiter, so the template knows its format',
  'Fn::FindInMap': 'a key names a mapping entry, which is public',
  'Fn::GetAZs': 'takes a region, which is public',
  'Fn::Cidr': 'takes an address block, which is public',
};

export const SHAPES: ReadonlyArray<readonly [string, Shape]> = Object.values(INTRINSICS).flatMap(
  (entry) => (typeof entry === 'string' ? [] : Object.entries(entry))
);

/** What a service named `name` is sent when the secret is `secret`. */
export const expectedVariables = (secret: string, revision: string): Json[] => [
  ...SHAPES.map(([Name, shape]) => ({ Name, Value: shape.value(secret) })),
  { Name: 'revision', Value: revision },
];

const service = (name: string, secret: unknown, revision: string, extra: Json = {}): Json => ({
  Type: SERVICE,
  Properties: {
    ServiceName: name,
    // Alone in its property: the list below holds derived text too, which cdkd treats as a whole.
    Password: secret,
    SourceConfiguration: {
      ImageRepository: {
        ImageIdentifier: 'public.ecr.aws/app/server:1',
        ImageRepositoryType: 'ECR_PUBLIC',
        ImageConfiguration: {
          RuntimeEnvironmentVariables: [
            ...SHAPES.map(([Name, shape]) => ({ Name, Value: shape.node(secret) })),
            { Name: 'revision', Value: revision },
          ],
        },
      },
    },
  },
  ...extra,
});
const nested = (file: string, Parameters: Json): Json => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: { TemplateURL: `https://s3.amazonaws.com/assets/${file}`, Parameters },
  Metadata: { 'aws:asset:path': file },
});
const Conditions = { Yes: { 'Fn::Equals': ['a', 'a'] }, No: { 'Fn::Equals': ['a', 'b'] } };
const given = (name: string): Json => ({
  Given: { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: name }, ''] }] },
  Either: { 'Fn::Or': [{ Condition: 'Given' }, { Condition: 'No' }] },
  Both: { 'Fn::And': [{ Condition: 'Given' }, { Condition: 'Yes' }] },
});

export type Source = 'NoEcho parameter' | 'secret reference' | 'custom resource answer';
export const SECRET_ID = 'app/db';
export const SERVICES = [
  'web-root',
  'web-child',
  'web-grandchild',
  'web-import',
  'web-output',
  'web-last',
] as const;

export function app(source: Source, secret: string, revision: string) {
  const read = {
    'NoEcho parameter': { Ref: 'Secret' },
    'secret reference': `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}`,
    'custom resource answer': { 'Fn::GetAtt': ['Issuer', 'Token'] },
  }[source];
  const parameter = source === 'NoEcho parameter';
  const grandchild = {
    Parameters: { Handed: { Type: 'String', NoEcho: true } },
    Conditions: { ...Conditions, ...given('Handed') },
    Resources: { Web: service('web-grandchild', { Ref: 'Handed' }, revision) },
  };
  const child = {
    Parameters: { Passed: { Type: 'String' }, Url: { Type: 'String' } },
    Conditions,
    Resources: {
      Web: service('web-child', { Ref: 'Passed' }, revision),
      Grand: nested('grandchild.json', { Handed: { Ref: 'Passed' } }),
    },
    Outputs: { Back: { Value: { Ref: 'Url' } } },
  };
  const root = {
    ...(parameter && {
      Parameters: { Secret: { Type: 'String', NoEcho: true, Default: secret } },
    }),
    Conditions: { ...Conditions, ...(parameter && given('Secret')) },
    Resources: {
      Issuer: { Type: 'Custom::Issuer', Properties: { ServiceToken: HANDLER, revision } },
      Web: service('web-root', read, revision),
      Caller: {
        Type: 'Custom::Caller',
        Properties: {
          ServiceToken: HANDLER,
          // CloudFormation refuses a secret reference in a custom resource's properties.
          ...(source !== 'secret reference' && { Password: read, Url: SHAPES[1]![1].node(read) }),
          revision,
        },
      },
      Child: nested('child.json', { Passed: read, Url: SHAPES[1]![1].node(read) }),
      Last: service('web-last', read, revision, {
        DependsOn: ['Issuer', 'Web', 'Caller', 'Child'],
      }),
    },
    Outputs: {
      Whole: { Value: read, Export: { Name: 'twin-whole' } },
      Url: { Value: SHAPES[1]![1].node(read) },
    },
  };
  const reader = {
    Conditions,
    Resources: {
      Import: service('web-import', { 'Fn::ImportValue': 'twin-whole' }, revision),
      Output: service(
        'web-output',
        { 'Fn::GetStackOutput': { StackName: 'Twin', OutputName: 'Whole' } },
        revision
      ),
    },
  };
  return {
    stacks: { Twin: root, Reader: reader },
    files: { 'child.json': child, 'grandchild.json': grandchild },
    order: { Reader: ['Twin'] },
  };
}
