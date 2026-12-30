/** One reader of a masked value, text around it, per source of the value. */
import { createHash } from 'node:crypto';
import { HANDLER, SERVICE, type Json } from './_secret-twin-world.js';

export interface Release {
  readonly secret: string;
  /** The public text before the secret. */
  readonly lead: string;
  readonly revision: string;
  /** Changes a resource beside the secret's source, so that the source's stack is deployed. */
  readonly sourceRevision: string;
  readonly name: string;
  readonly added: boolean;
  /** Changes the last resource, which a failing deploy fails at. */
  readonly attempt: number;
}

export interface Source {
  readonly read: unknown;
  /** What the read answers, for a secret. */
  readonly value: (secret: string) => string;
  /** What a refusal must name. */
  readonly named: RegExp;
  readonly own?: (
    release: Release,
    files: Record<string, Json>
  ) => { Parameters?: Json; Resources?: Json };
  readonly stacks?: (release: Release) => Record<string, Json>;
}

const whole = (secret: string): string => secret;
const middle = (secret: string): string => `m:${secret}`;
const secretParameter = ({ secret }: Release): Json => ({
  Secret: { Type: 'String', NoEcho: true, Default: secret },
});
const service = (name: string, revision: string, text: unknown, more: Json = {}): Json => ({
  Type: SERVICE,
  Properties: {
    ServiceName: name,
    // Alone in its property, and beside a public value in a list.
    Password: text,
    SourceConfiguration: {
      Variables: [
        { Name: 'text', Value: text },
        { Name: 'revision', Value: revision },
      ],
    },
  },
  ...more,
});
/** Each nested template is an asset named by its content, as the CDK names it. */
const nested = (files: Record<string, Json>, template: Json, Parameters: Json = {}): Json => {
  const file = `${createHash('sha256').update(JSON.stringify(template)).digest('hex')}.json`;
  files[file] = template;
  return {
    Type: 'AWS::CloudFormation::Stack',
    Properties: { TemplateURL: `https://s3.amazonaws.com/assets/${file}`, Parameters },
    Metadata: { 'aws:asset:path': file },
  };
};
const producer = (release: Release): Json => ({
  Parameters: secretParameter(release),
  Resources: { Beside: service('beside', release.sourceRevision, 'public') },
  Outputs: { Key: { Value: { Ref: 'Secret' }, Export: { Name: 'mask-key' } } },
});
const imported = { 'Fn::ImportValue': 'mask-key' };

export const SOURCES = {
  'NoEcho parameter': {
    read: { Ref: 'Secret' },
    value: whole,
    named: /Secret/,
    own: (release) => ({ Parameters: secretParameter(release) }),
  },
  'Fn::ImportValue': {
    read: imported,
    value: whole,
    named: /mask-key/,
    stacks: (release) => ({ P: producer(release) }),
  },
  'Fn::GetStackOutput': {
    read: { 'Fn::GetStackOutput': { StackName: 'P', OutputName: 'Key' } },
    value: whole,
    named: /\bKey\b/,
    stacks: (release) => ({ P: producer(release) }),
  },
  'output of a middle stack': {
    read: { 'Fn::GetStackOutput': { StackName: 'M', OutputName: 'Around' } },
    value: middle,
    named: /Around/,
    stacks: (release) => ({
      P: producer(release),
      M: {
        Resources: { Beside: service('beside-middle', release.sourceRevision, 'public') },
        Outputs: { Around: { Value: { 'Fn::Join': ['', ['m:', imported]] } } },
      },
    }),
  },
  'nested stack output': {
    read: { 'Fn::GetAtt': ['Child', 'Outputs.Key'] },
    value: whole,
    named: /Child/,
    own: (release, files) => ({
      Resources: { Child: nested(files, producerOutput(release, {}, { Ref: 'Secret' })) },
    }),
  },
  'output two nested stacks up': {
    read: { 'Fn::GetAtt': ['Child', 'Outputs.Key'] },
    value: middle,
    named: /Child/,
    own: (release, files) => {
      const grandchild = producerOutput(release, {}, { Ref: 'Secret' }, 'beside-grand');
      const child = producerOutput(
        release,
        { Grand: nested(files, grandchild) },
        { 'Fn::Join': ['', ['m:', { 'Fn::GetAtt': ['Grand', 'Outputs.Key'] }]] }
      );
      return { Resources: { Child: nested(files, child) } };
    },
  },
  'resource attribute': {
    read: { 'Fn::GetAtt': ['Issuer', 'Token'] },
    value: whole,
    named: /Issuer/,
    own: ({ sourceRevision }) => ({
      Resources: {
        Issuer: { Type: 'Custom::Issuer', Properties: { ServiceToken: HANDLER, sourceRevision } },
      },
    }),
  },
} as const satisfies Record<string, Source>;
export type SourceName = keyof typeof SOURCES;

function producerOutput(release: Release, more: Json, Value: unknown, name = 'beside'): Json {
  return {
    Parameters: secretParameter(release),
    Resources: { Beside: service(name, release.sourceRevision, 'public'), ...more },
    Outputs: { Key: { Value } },
  };
}

const TAIL = '@host';
const joined = (secret: string, lead: string): string => `${lead}${secret}${TAIL}`;
const join = (read: unknown, lead: unknown): Json => ({ 'Fn::Join': ['', [lead, read, TAIL]] });
/** The `Fn::Sub` text that names the read itself; undefined where only a variable can. */
function placeholder(read: unknown): string | undefined {
  const { Ref, 'Fn::GetAtt': attribute } = read as { Ref?: string; 'Fn::GetAtt'?: string[] };
  const name = Ref ?? attribute?.join('.');
  return name === undefined ? undefined : `\${${name}}`;
}

export interface Text {
  readonly node: (read: unknown, lead: string) => unknown;
  readonly value: (secret: string, lead: string) => string;
  /** The reader is in a nested stack, which gets `node` as a parameter and reads this. */
  readonly taken?: (lead: string) => unknown;
  readonly skip?: (read: unknown) => boolean;
}

export const LEADS = ['db://app:', 'db://new:'] as const;
export const TEXTS: Readonly<Record<string, Text>> = {
  whole: { node: (read) => read, value: (secret) => secret },
  'Fn::Join': { node: join, value: joined },
  'Fn::Sub with a variable': {
    node: (read, lead) => ({ 'Fn::Sub': [`${lead}\${V}${TAIL}`, { V: read }] }),
    value: joined,
  },
  'Fn::Sub': {
    node: (read, lead) => ({ 'Fn::Sub': `${lead}${placeholder(read)!}${TAIL}` }),
    value: joined,
    skip: (read) => placeholder(read) === undefined,
  },
  'Fn::Base64': {
    node: (read, lead) => ({ 'Fn::Base64': join(read, lead) }),
    value: (secret, lead) => Buffer.from(joined(secret, lead)).toString('base64'),
  },
  'a mapping': {
    node: (read, lead) =>
      join(read, { 'Fn::FindInMap': ['Leads', `L${LEADS.indexOf(lead as never)}`, 'text'] }),
    value: joined,
  },
  'a condition branch': {
    node: (read, lead) => ({ 'Fn::If': ['Yes', join(read, lead), 'none'] }),
    value: joined,
  },
  'a mask the author wrote beside it': {
    node: (read, lead) => join(read, `${lead}***|`),
    value: (secret, lead) => joined(secret, `${lead}***|`),
  },
  'Fn::Base64 around a mask the author wrote too': {
    node: (read, lead) => ({ 'Fn::Base64': join(read, `${lead}***|`) }),
    value: (secret, lead) => Buffer.from(joined(secret, `${lead}***|`)).toString('base64'),
  },
  'Fn::Base64 inside a text': {
    node: (read, lead) => ({
      'Fn::Join': ['', ['echo ', { 'Fn::Base64': join(read, lead) }, ' | base64 -d']],
    }),
    value: (secret, lead) =>
      `echo ${Buffer.from(joined(secret, lead)).toString('base64')} | base64 -d`,
  },
  'a nested stack parameter': { node: join, value: joined, taken: () => ({ Ref: 'Given' }) },
  'text inside the nested stack that is given it': {
    node: (read) => read,
    value: joined,
    taken: (lead) => ({ 'Fn::Sub': `${lead}\${Given}${TAIL}` }),
  },
};
export type TextName = keyof typeof TEXTS & string;
export const AUTHORS_MASK = 'a-***';

/** The texts a source can be read in, each in one reader of the same stack. */
export const textsOf = (source: Source): string[] =>
  Object.keys(TEXTS).filter((name) => TEXTS[name]!.skip?.(source.read) !== true);

export function app(source: Source, release: Release) {
  const { lead, revision, name, added } = release;
  const files: Record<string, Json> = {};
  const own = source.own?.(release, files) ?? {};
  const reader = (as: string, text: Text): Json => {
    const node = text.node(source.read, lead);
    if (text.taken === undefined) return service(as, revision, node);
    const taker = {
      Parameters: { Given: { Type: 'String', NoEcho: true } },
      Resources: { Taker: service(as, revision, text.taken(lead)) },
    };
    return nested(files, taker, { Given: node });
  };
  const texts = textsOf(source).map((key, index) => [index, TEXTS[key]!] as const);
  const readers: Json = Object.fromEntries(
    texts.flatMap(([index, text]) => [
      [`Web${index}`, reader(`${name}-${index}`, text)],
      ...(added ? [[`Added${index}`, reader(`added-${index}`, text)]] : []),
    ])
  );
  const root = {
    ...(own.Parameters && { Parameters: own.Parameters }),
    Mappings: { Leads: Object.fromEntries(LEADS.map((l, i) => [`L${i}`, { text: l }])) },
    Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
    Resources: {
      ...own.Resources,
      ...readers,
      Author: service('author', revision, AUTHORS_MASK),
      Last: service('last', `${revision}-${release.attempt}`, 'public', {
        DependsOn: [...Object.keys(readers), 'Author'],
      }),
    },
    Outputs: {
      ...Object.fromEntries(
        texts.map(([index, text]) => [
          `Text${index}`,
          { Value: text.node(source.read, lead), Export: { Name: `mask-text-${index}` } },
        ])
      ),
      Author: { Value: AUTHORS_MASK },
    },
  };
  const others = source.stacks?.(release) ?? {};
  const stacks: Record<string, Json> = { ...others, R: root };
  const order: Record<string, string[]> = {
    R: Object.keys(others),
    ...('M' in others && { M: ['P'] }),
  };
  return { stacks, files, order };
}
