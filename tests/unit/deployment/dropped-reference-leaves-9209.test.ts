/**
 * A create-only property is replaced for a reference its text no longer has only where today's
 * text is known: every way a template can give a value, with that text known and unknown.
 */
import { describe, expect, it } from 'vite-plus/test';
import {
  droppedReferenceLeaves,
  referenceTextsPassed,
  UNKNOWN_TEXT,
} from '../../../src/deployment/encoded-reference-text.js';

const TOKEN = '{{resolve:ssm:/app/public:1}}';
const template = {
  Mappings: { M: { K: { held: TOKEN, plain: 'v' } } },
  Resources: {
    Child: { Type: 'AWS::CloudFormation::Stack' },
    Answer: { Type: 'Custom::Source' },
    Quiet: { Type: 'Custom::Source' },
    Topic: { Type: 'AWS::SNS::Topic' },
  },
} as never;
const resources = {
  Child: { attributes: { 'Outputs.X': 'v' } },
  Answer: { attributes: { X: TOKEN } },
  Quiet: { attributes: { X: 'v' } },
  Topic: { attributes: { TopicName: 'v' } },
} as never;
const parameters: Record<string, unknown> = { held: TOKEN, plain: 'v', unknown: UNKNOWN_TEXT };

/** Each read, with whether today's text is known to hold no reference. */
const READS: Array<[string, unknown, boolean]> = [
  ['a literal', 'v', true],
  ['a parameter without it', { Ref: 'plain' }, true],
  ['a parameter with it', { Ref: 'held' }, false],
  ['a parameter whose text is unknown', { Ref: 'unknown' }, false],
  ['a mapping without it', { 'Fn::FindInMap': ['M', 'K', 'plain'] }, true],
  ['a mapping with it', { 'Fn::FindInMap': ['M', 'K', 'held'] }, false],
  ['an attribute', { 'Fn::GetAtt': ['Topic', 'TopicName'] }, true],
  ['an answer without it', { 'Fn::GetAtt': ['Quiet', 'X'] }, true],
  ['an answer with it', { 'Fn::GetAtt': ['Answer', 'X'] }, false],
  ['an output', { 'Fn::GetAtt': ['Child', 'Outputs.X'] }, false],
  ['an output, as text', { 'Fn::GetAtt': 'Child.Outputs.X' }, false],
  ['an output in a Sub', { 'Fn::Sub': '${Child.Outputs.X}' }, false],
  ['an import', { 'Fn::ImportValue': 'e' }, false],
  ['an output of another stack', { 'Fn::GetStackOutput': { StackName: 's' } }, false],
];
const WRAPS: Array<[string, (read: unknown) => unknown, string]> = [
  ['itself', (read) => read, TOKEN],
  ['a list', (read) => [read], TOKEN],
  ['Join', (read) => ({ 'Fn::Join': ['', ['x', read]] }), `x${TOKEN}`],
  ['Sub', (read) => ({ 'Fn::Sub': ['x${V}', { V: read }] }), `x${TOKEN}`],
  ['Base64', (read) => ({ 'Fn::Base64': read }), Buffer.from(TOKEN).toString('base64')],
];
const from = {
  template,
  resources,
  conditions: {},
  parameter: (name: string) => parameters[name],
  // As the diff resolves: a public reference is its value, wherever it came from.
  resolve: async () => 'v',
};

describe.each(WRAPS)('%s', (wrap, build, text) => {
  it.each(READS)('of %s', async (_label, read, known) => {
    const stored = wrap === 'a list' ? [text] : text;
    const dropped = await droppedReferenceLeaves(build(read), stored, from);
    expect(dropped).toHaveLength(known ? 1 : 0);
  });
});

it('hands a nested stack the text of a reference, or that it cannot be told', async () => {
  const passed = Object.fromEntries(READS.map(([label, read]) => [label, read]));
  const texts = await referenceTextsPassed(passed, from);
  expect(Object.fromEntries(texts)).toEqual({
    'a parameter with it': TOKEN,
    'a mapping with it': TOKEN,
    ...Object.fromEntries(
      READS.filter(([label]) => /unknown|attribute|answer|output|import/.test(label)).map(
        ([label]) => [label, UNKNOWN_TEXT]
      )
    ),
  });
});
