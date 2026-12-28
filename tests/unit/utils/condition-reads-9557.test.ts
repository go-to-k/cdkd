import { describe, expect, it } from 'vite-plus/test';
import { verdictsIndependentOfParameters } from '../../../src/cli/commands/import/nested-noecho.js';
import { conditionReads, conditionsReadingOnly } from '../../../src/utils/condition-reads.js';

type Build = (inner: unknown) => unknown;

/** Every way an operand can name `name`. */
const OPERANDS: Record<string, (name: string) => unknown> = {
  Ref: (name) => ({ Ref: name }),
  'Fn::Sub text': (name) => ({ 'Fn::Sub': `x-\${${name}}` }),
  'Fn::Sub list text': (name) => ({ 'Fn::Sub': [`\${V}-\${${name}}`, { V: 'v' }] }),
  'Fn::Sub variable value': (name) => ({ 'Fn::Sub': ['${V}', { V: { Ref: name } }] }),
  'Fn::Sub in an Fn::Sub variable': (name) => ({
    'Fn::Sub': ['${V}', { V: { 'Fn::Sub': `\${${name}}` } }],
  }),
  // The variable is another name than the parameter, or bound to it.
  'Fn::Sub variable of that name, bound to it': (name) => ({
    'Fn::Sub': [`\${${name}}`, { [name]: { Ref: name } }],
  }),
};
const AROUND_OPERAND: Record<string, Build> = {
  itself: (inner) => inner,
  'FindInMap map': (inner) => ({ 'Fn::FindInMap': [inner, 'k', 'v'] }),
  'FindInMap first key': (inner) => ({ 'Fn::FindInMap': ['M', inner, 'v'] }),
  'FindInMap second key': (inner) => ({ 'Fn::FindInMap': ['M', 'k', inner] }),
  'FindInMap default': (inner) => ({ 'Fn::FindInMap': ['M', 'k', 'v', { DefaultValue: inner }] }),
  Join: (inner) => ({ 'Fn::Join': ['-', ['a', inner]] }),
  Select: (inner) => ({ 'Fn::Select': [0, [inner]] }),
  'If branch': (inner) => ({ 'Fn::If': ['Region', 'a', inner] }),
  Base64: (inner) => ({ 'Fn::Base64': inner }),
  'Cidr block': (inner) => ({ 'Fn::Select': [0, { 'Fn::Cidr': [inner, 2, 8] }] }),
  'Cidr count': (inner) => ({ 'Fn::Select': [0, { 'Fn::Cidr': ['10.0.0.0/16', inner, 8] }] }),
  'Select of a Split': (inner) => ({ 'Fn::Select': [0, { 'Fn::Split': ['-', inner] }] }),
};
const equals: Build = (inner) => ({ 'Fn::Equals': [inner, 'x'] });
const AROUND_CONDITION: Record<string, Build> = {
  Equals: (inner) => inner,
  Not: (inner) => ({ 'Fn::Not': [inner] }),
  And: (inner) => ({ 'Fn::And': [equals('a'), inner] }),
  Or: (inner) => ({ 'Fn::Or': [equals('a'), { 'Fn::Not': [inner] }] }),
};

describe('which conditions the import decides without the parameters (#9557)', () => {
  const kept = (Conditions: Record<string, unknown>): string[] =>
    Object.keys(
      verdictsIndependentOfParameters(
        { Parameters: { Stage: { Type: 'String' } }, Conditions, Resources: {} } as never,
        Object.fromEntries(Object.keys(Conditions).map((name) => [name, true]))
      )!
    ).sort();

  const Region = equals({ Ref: 'AWS::Region' });

  const forms = Object.entries(OPERANDS).flatMap(([operand, read]) =>
    Object.entries(AROUND_OPERAND).flatMap(([place, at]) =>
      Object.entries(AROUND_CONDITION).map(([nesting, nest]) => ({
        operand,
        place,
        nesting,
        write: (name: string) => nest(equals(at(read(name)))),
      }))
    )
  );

  it.each(forms)('$operand, in $place, under $nesting', ({ write }) => {
    for (const name of ['Stage', 'AWS::StackName', 'AWS::StackId', 'AWS::NotificationARNs']) {
      const direct = write(name);
      expect([name, kept({ Region, Direct: direct, Through: { Condition: 'Direct' } })]).toEqual([name, ['Region']]);
      const nested = { 'Fn::Not': [{ Condition: 'Through' }] };
      expect(kept({ Region, Twice: nested, Through: { Condition: 'Direct' }, Direct: direct })).toEqual(['Region']);
    }
    expect(kept({ Region, Direct: write('AWS::Region'), Through: { Condition: 'Direct' } })).toEqual([
      'Direct',
      'Region',
      'Through',
    ]);
  });

  it.each([
    ['a literal', 'a'],
    ['escaped text', { 'Fn::Sub': '${!Stage}' }],
    ['a variable that hides the parameter', { 'Fn::Sub': ['${Stage}', { Stage: 'x' }] }],
    ['a variable with the name of a function', { 'Fn::Sub': ['${Ref}', { Ref: 'Stage' }] }],
  ])('decides one that reads %s', (_what, operand) => {
    expect(kept({ C: equals(operand) })).toEqual(['C']);
  });

  it.each([
    ['an unknown function', equals({ 'Fn::New': ['a'] })],
    ['a function that reads outside the template', equals({ 'Fn::ImportValue': 'a' })],
    // The resolver has no case for these two, so their verdict would be a wrong `false`.
    ['Fn::Length', equals({ 'Fn::Length': ['a'] })],
    ['Fn::ToJsonString', equals({ 'Fn::ToJsonString': { a: 1 } })],
    ['a condition that is not declared', { Condition: 'Missing' }],
    ['a malformed Fn::Sub', equals({ 'Fn::Sub': [{ Ref: 'AWS::Region' }, {}] })],
    ['a malformed Ref', equals({ Ref: ['Stage'] })],
  ])('leaves %s to the deploy', (_what, definition) => {
    expect(kept({ C: definition })).toEqual([]);
  });

  it('follows the condition an Fn::If names, and leaves one it cannot read', () => {
    const branch = (name: unknown) => equals({ 'Fn::If': [name, 'a', 'b'] });
    const Fixed = equals('a');
    const Reads = equals({ 'Fn::Sub': '${Stage}' });
    expect(kept({ C: branch('Fixed'), Fixed })).toEqual(['C', 'Fixed']);
    expect(kept({ C: branch('Reads'), Reads })).toEqual([]);
    expect(kept({ C: branch('Missing') })).toEqual([]);
    expect(kept({ C: branch({ Ref: 'AWS::Region' }) })).toEqual([]);
  });

  it('answers a cycle the same in any order, and a very deep definition as unknown', () => {
    const cycle = { A: { Condition: 'B' }, B: { 'Fn::Or': [{ Condition: 'A' }, equals({ Ref: 'Stage' })] } };
    expect(kept(cycle)).toEqual([]);
    expect(kept({ B: cycle.B, A: cycle.A })).toEqual([]);
    let deep: unknown = { Ref: 'Stage' };
    for (let i = 0; i < 300; i++) deep = [deep];
    expect(conditionReads(deep).complete).toBe(false);
  });

  it('keeps the conditions whose names the caller knows', () => {
    const definitions = { C: equals({ 'Fn::Sub': '${Stage}' }), D: equals({ Ref: 'Other' }) };
    expect([...conditionsReadingOnly(definitions, (name) => name === 'Stage')]).toEqual(['C']);
  });
});
