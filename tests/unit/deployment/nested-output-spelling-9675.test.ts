/** Which recorded outputs of a nested stack hold each secret as its whole reference (#9675). */
import { describe, expect, it } from 'vite-plus/test';
import type { NestedTemplate } from '../../../src/deployment/masked-property-fingerprints/input-walk.js';
import { markSameGenerationBag } from '../../../src/deployment/secret-redaction.js';
import { cutSecretParameters } from '../../../src/deployment/secret-redaction/nested-stack/parameter-tables.js';
import { jsonTextNode } from '../../../src/utils/json-text-mark.js';
import { spellsWholeReferences } from '../../../src/deployment/nested-output-spelling.js';

const T = '{{resolve:secretsmanager:app:SecretString:pw::}}';
const PIECE = 'cutPiece';
const X = { Ref: 'X' };
const cut = { 'Fn::Select': [1, { 'Fn::Split': ['-', X] }] };
const nested = (template: object, childTemplate: NestedTemplate['childTemplate'] = () => undefined): NestedTemplate => ({
  template: { Resources: {}, ...template } as never,
  identity: 'child',
  childTemplate,
});
const GRANDCHILD = nested({
  Parameters: { Y: { Type: 'String' } },
  Outputs: { Whole: { Value: { 'Fn::Sub': 'g${Y}' } }, Cut: { Value: { 'Fn::Join': ['', [{ Ref: 'Y' }, { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: 'Y' }] }] }]] } } },
});
const TEMPLATE = {
  Parameters: {
    X: { Type: 'String' },
    Plain: { Type: 'String' },
    Quoted: { Type: 'String' },
    Given: { Type: 'String', Default: 'dflt' },
    Empty: { Type: 'String', Default: '' },
    Hidden: { Type: 'String', NoEcho: true },
    List: { Type: 'CommaDelimitedList' },
    Ami: { Type: 'AWS::SSM::Parameter::Value<String>' },
  },
  Resources: {
    B: { Type: 'AWS::S3::Bucket', Properties: {} },
    Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: cut } },
    Custom: { Type: 'Custom::Thing', Properties: { P: X } },
    G: { Type: 'AWS::CloudFormation::Stack', Properties: { Parameters: { Y: X } } },
  },
};
const PARAMETERS = { X: `u:${T}`, Plain: 'pub', Quoted: 'p"b', Hidden: 'n', List: 'a,b', Ami: '/ami/path' };

const judge = (
  value: unknown,
  text: string,
  { record = { secretNamedAttributes: [] }, parameters = PARAMETERS as object, own = {}, given = parameters, written = true } = {} as {
    record?: { secretNamedAttributes?: string[]; wholeReferenceOutputs?: string[] };
    parameters?: object;
    own?: object;
    given?: object;
    written?: boolean;
  }
): boolean =>
  spellsWholeReferences(
    {
      template: {
        Parameters: { Own: { Type: 'String' }, Clear: { Type: 'String' } },
        Resources: { Row: { Type: 'AWS::CloudFormation::Stack', Properties: { Parameters: given } } },
      } as never,
      childTemplate: () =>
        nested({ ...TEMPLATE, Outputs: { Out: { Value: value } } }, (id) => (id === 'G' ? GRANDCHILD : undefined)),
      inherited: undefined,
      parameters: undefined,
      ...own,
    },
    {
      logicalId: 'Row',
      record: { properties: written ? markSameGenerationBag({}) : {}, ...record } as never,
      parameters,
    },
    'Outputs.Out',
    text
  );

describe('spellsWholeReferences', () => {
  it.each<[unknown, string]>([
    [X, `u:${T}`],
    [{ 'Fn::Sub': 'db://${X}@${Plain}/${Given}' }, `db://u:${T}@pub/dflt`],
    [{ 'Fn::Sub': ['${V}${!Kept}', { V: { 'Fn::Join': ['-', [X, 7]] } }] }, `u:${T}-7\${Kept}`],
    [{ 'Fn::Sub': '${X}@${B.DomainName}:${AWS::Region}!' }, `u:${T}@any.host:us-east-1!`],
    [{ 'Fn::Join': ['|', [X, { Ref: 'B' }]] }, `u:${T}|bucket`],
    [{ 'Fn::Join': ['|', [X, { 'Fn::Select': [0, { 'Fn::Split': [',', { Ref: 'Plain' }] }] }]] }, `u:${T}|pub`],
    [{ 'Fn::Join': ['|', [X, { Ref: 'Ami' }]] }, `u:${T}|ami-1`],
    [{ 'Fn::Join': ['|', [X, jsonTextNode({ Ref: 'Quoted' }, 1)]] }, `u:${T}|p\\"b`],
    [{ 'Fn::GetAtt': ['G', 'Outputs.Whole'] }, `gu:${T}`],
    // A bound value drops or keeps the secret's own edge whitespace.
    [{ 'Fn::Sub': '[${X}]' }, `[u:  ${T}]`],
  ])('%j spells %s', (value, text) => {
    expect(judge(value, text)).toBe(true);
    expect(judge(value, text.replace(T, 'plaintext'))).toBe(false);
  });

  it.each<[string, unknown, string]>([
    ['a piece in Fn::Join', { 'Fn::Join': ['|', [X, cut]] }, `u:${T}|${PIECE}`],
    ['a piece in a variable of Fn::Sub', { 'Fn::Sub': ['${X}|${C}', { C: cut }] }, `u:${T}|${PIECE}`],
    ['a piece in a grandchild', { 'Fn::GetAtt': ['G', 'Outputs.Cut'] }, `u:${T}${PIECE}`],
    ['a piece an attribute answers', { 'Fn::Sub': '${X}|${Q.QueueName}' }, `u:${T}|${PIECE}`],
    ['an encoding', { 'Fn::Join': ['|', [X, { 'Fn::Base64': X }]] }, `u:${T}|${PIECE}`],
    ['a custom resource', { 'Fn::Sub': '${X}|${Custom.Any}' }, `u:${T}|${PIECE}`],
    ['another stack', { 'Fn::Join': ['|', [X, { 'Fn::ImportValue': 'n' }]] }, `u:${T}|${PIECE}`],
    ['another stack, picked from', { 'Fn::Join': ['|', [X, { 'Fn::Select': [0, [{ 'Fn::ImportValue': 'n' }]] }]] }, `u:${T}|${PIECE}`],
    ['an output of another stack, picked from', { 'Fn::Join': ['|', [X, { 'Fn::Select': [0, [{ 'Fn::GetStackOutput': { StackName: 's', OutputName: 'o' } }]] }]] }, `u:${T}|${PIECE}`],
    ['another text before a gap', { 'Fn::Sub': 'a${X}${B}' }, `b u:${T}bucket`],
    ['a NoEcho parameter', { 'Fn::Sub': '${X}|${Hidden}' }, `u:${T}|n`],
    ['a credential AWS minted', { 'Fn::Sub': '${X}|${B.SecretAccessKey}' }, `u:${T}|${PIECE}`],
    ['an output of a product', { 'Fn::Sub': '${X}|${B.Outputs.Any}' }, `u:${T}|${PIECE}`],
    ['a list', { 'Fn::Sub': '${X}|${List}' }, `u:${T}|a,b`],
    ['an unknown name', { 'Fn::Sub': '${X}|${Gone.Arn}' }, `u:${T}|gone`],
    ['a delimiter that is not text', { 'Fn::Join': [X, [X, 'a']] }, `u:${T}u:${T}a`],
    ['another text before it', { 'Fn::Sub': 'a${X}' }, `b u:${T}`],
    ['another text between gaps', { 'Fn::Sub': '${B}${X}${B}' }, `bucket${PIECE}${T}bucket`],
    ['another text after a gap', { 'Fn::Sub': '${B}${X}' }, `bucketu:${T}${PIECE}`],
  ])('refuses %s', (_label, value, text) => {
    expect(judge(value, text)).toBe(false);
  });

  it('refuses a row whose outputs nothing judged, or whose output is named after a secret', () => {
    expect(judge(X, `u:${T}`, { record: {} })).toBe(false);
    expect(judge(X, `u:${T}`, { record: { secretNamedAttributes: ['Outputs.Out'] } })).toBe(false);
    expect(judge(X, `u:${T}`, { record: { secretNamedAttributes: ['Outputs.Other'] } })).toBe(true);
  });

  it('refuses an SSM parameter whose name holds a secret', () => {
    const parameters = { ...PARAMETERS, Ami: T };
    expect(judge({ 'Fn::Sub': '${X}|${Ami}' }, `u:${T}|${PIECE}`, { parameters })).toBe(false);
  });

  it('refuses a masked parameter', () => {
    expect(judge(X, '***', { parameters: { X: '***' } })).toBe(false);
  });

  it('keeps an output that was checked, whatever the template says now', () => {
    const record = { wholeReferenceOutputs: ['Outputs.Out'] };
    expect(judge('other', `u:${T}`, { record })).toBe(true);
    expect(judge('other', `u:${T}`, { record: { wholeReferenceOutputs: ['Outputs.Other'] } })).toBe(false);
  });

  it('refuses a parameter this stack was passed as a text its parent could not spell', () => {
    const own = { inherited: new Map([['plain-secret', T]]), parameters: { Own: 'pie-plain-secret', Clear: `pub` } };
    const judged = (X: unknown, bound: string): boolean =>
      judge({ 'Fn::Sub': '${X}|${Plain}' }, `${bound}|${T}`, { own, given: { X, Plain: T }, parameters: { X: bound, Plain: T } });
    expect(judged({ Ref: 'Own' }, 'pie-plain-secret')).toBe(false);
    expect(judged({ 'Fn::Sub': '${Own}' }, 'pie-plain-secret')).toBe(false);
    expect(judged({ Ref: 'Clear' }, 'pub')).toBe(true);
  });

  it('refuses a parameter this stack was passed as a piece too short to find in its text', () => {
    const inherited = new Map([['plain-secret', T]]);
    const judged = (): boolean =>
      judge({ 'Fn::Sub': '${X}|${Plain}' }, `pie|${T}`, {
        own: { inherited, parameters: { Own: 'pie' } },
        given: { X: { Ref: 'Own' }, Plain: T },
        parameters: { X: 'pie', Plain: T },
      });
    expect(judged()).toBe(true);
    cutSecretParameters.set(inherited, new Set(['Own']));
    expect(judged()).toBe(false);
  });

  it('reads a parameter as bound without its edge whitespace', () => {
    expect(judge(X, `u:${T}:w`, { given: { X: ` u:${T}:w\n` }, parameters: { X: `u:${T}:w` } })).toBe(true);
  });

  it('refuses a piece the row passes, whatever its record holds', () => {
    const bound = `${T}|${PIECE}`;
    const given = { X: { 'Fn::Join': ['|', [T, { 'Fn::Select': [1, { 'Fn::Split': ['-', T] }] }]] } };
    expect(judge(X, bound, { parameters: { X: bound }, given })).toBe(false);
    expect(judge(X, bound, { parameters: { X: bound }, given: { X: T } })).toBe(false);
  });

  it('guesses no text of a row another run wrote', () => {
    const value = { 'Fn::Sub': '${X}|${B}' };
    expect(judge(value, `u:${T}|bucket`)).toBe(true);
    expect(judge(value, `u:${T}|${PIECE}`, { written: false })).toBe(false);
    expect(judge(X, `u:${T}`, { written: false })).toBe(true);
    const parameters = { X: `u:${T}|${PIECE}` };
    const given = { X: { 'Fn::Sub': `u:${T}|\${AWS::Region}` } };
    expect(judge(X, parameters.X, { parameters, given, written: false })).toBe(false);
  });

  it('gives up on an empty parameter repeated too often', () => {
    const empty = '${Empty}'.repeat(3000);
    const value = { 'Fn::Sub': [`\${X}${'${V}'.repeat(3000)}`, { V: { 'Fn::Sub': empty } }] };
    expect(judge(value, `u:${T}`)).toBe(false);
  });

  it('gives up on a text that doubles at every step', () => {
    let value: unknown = X;
    for (let i = 0; i < 40; i++) value = { 'Fn::Sub': ['${V}${V}', { V: value }] };
    expect(judge(value, `u:${T}`)).toBe(false);
  });
});
