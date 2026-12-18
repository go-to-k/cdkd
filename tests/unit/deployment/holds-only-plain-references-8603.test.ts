import { describe, it, expect } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8603: a write-only create-only property holding a replaced
 * resource as a MEMBER (Firehose `KinesisStreamSourceConfiguration`) raises
 * the same replacement ceiling as #4701's bare reference, and any value that
 * may carry a `NoEcho` or secret one keeps the #3803 exclusion.
 */
import { holdsOnlyPlainReferencesTo } from '../../../src/deployment/recreate-target-readers.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import {
  WRITE_ONLY_PATHS_SNAPSHOT,
  UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT,
} from '../../../src/provisioning/write-only-snapshot.generated.js';

const TYPES: Readonly<Record<string, string>> = {
  T: 'AWS::Kinesis::Stream',
  Other: 'AWS::IAM::Role',
  Cr: 'Custom::Thing',
  CfnCr: 'AWS::CloudFormation::CustomResource',
  Nested: 'AWS::CloudFormation::Stack',
  Key: 'AWS::IAM::AccessKey',
  Client: 'AWS::Cognito::UserPoolClient',
};
const typeOf = (logicalId: string): string | undefined => TYPES[logicalId];

// Every shape a reference to `T` can take inside a property value, and the
// sibling leaves it can sit beside.
const REFERENCES: ReadonlyArray<[string, unknown]> = [
  ['Ref', { Ref: 'T' }],
  ['GetAtt array', { 'Fn::GetAtt': ['T', 'Arn'] }],
  ['GetAtt string', { 'Fn::GetAtt': 'T.Arn' }],
];
const SAFE_SIBLINGS: ReadonlyArray<[string, unknown]> = [
  ['no sibling', undefined],
  ['a literal string', 'x'],
  ['a number', 1],
  ['a boolean', true],
  ['null', null],
  ['a GetAtt of another resource', { 'Fn::GetAtt': ['Other', 'Arn'] }],
  ['a Ref of another resource', { Ref: 'Other' }],
  ['a Ref of a custom resource (its physical id)', { Ref: 'Cr' }],
  ['a nested literal object', { A: { B: 'c' } }],
  ['a list of literals', ['a', 'b']],
  ['a pseudo parameter Ref', { Ref: 'AWS::Region' }],
  ['a literal IAM statement Condition', { Condition: { StringEquals: { 'aws:SourceAccount': 'x' } } }],
  // go-to-k/cdkd#8609: built from public parts only.
  ['a Fn::Join of public parts', { 'Fn::Join': ['', ['a', { Ref: 'Other' }]] }],
  ['a Fn::Sub of a resource', { 'Fn::Sub': '${Other}' }],
];
const UNSAFE_SIBLINGS: ReadonlyArray<[string, unknown]> = [
  ['a Fn::Join of a parameter', { 'Fn::Join': ['', ['a', { Ref: 'Param' }]] }],
  ['a Fn::Sub of a parameter', { 'Fn::Sub': '${Param}' }],
  ['a Fn::If', { 'Fn::If': ['C', 'a', 'b'] }],
  ['a Fn::Select', { 'Fn::Select': [0, ['a']] }],
  ['a Fn::ImportValue', { 'Fn::ImportValue': 'x' }],
  ['a parameter Ref (may be NoEcho)', { Ref: 'Param' }],
  ['a GetAtt of a custom resource', { 'Fn::GetAtt': ['Cr', 'Value'] }],
  ['a GetAtt of an AWS::CloudFormation::CustomResource', { 'Fn::GetAtt': ['CfnCr', 'Value'] }],
  ['a GetAtt of a nested stack', { 'Fn::GetAtt': ['Nested', 'Outputs.X'] }],
  ['a credential attribute (AccessKey SecretAccessKey)', { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] }],
  ['a credential attribute (UserPoolClient ClientSecret)', { 'Fn::GetAtt': ['Client', 'ClientSecret'] }],
  ['a credential-named attribute in the string spelling', { 'Fn::GetAtt': 'Other.Password' }],
  ['a secretsmanager dynamic reference', '{{resolve:secretsmanager:s:SecretString:k}}'],
  ['an ssm-secure dynamic reference', '{{resolve:ssm-secure:/p}}'],
  ['a plain ssm dynamic reference', '{{resolve:ssm:/p}}'],
  ['a Ref beside other keys', { Ref: 'Other', X: 1 }],
];
// Containers the pair is placed in: a member, a deeper member, a list item.
const CONTAINERS: ReadonlyArray<[string, (ref: unknown, sibling: unknown) => unknown]> = [
  ['object member', (ref, sib) => (sib === undefined ? { M: ref } : { M: ref, S: sib })],
  [
    'nested object member',
    (ref, sib) => ({ Outer: sib === undefined ? { M: ref } : { M: ref, S: sib } }),
  ],
  ['list item', (ref, sib) => (sib === undefined ? [ref] : [ref, sib])],
  ['list of objects', (ref, sib) => [{ M: ref, ...(sib === undefined ? {} : { S: sib }) }]],
];

describe('holdsOnlyPlainReferencesTo (go-to-k/cdkd#8603)', () => {
  it('a bare plain reference answers as isPlainReferenceTo did (#4701)', () => {
    for (const [, ref] of REFERENCES) expect(holdsOnlyPlainReferencesTo(ref, 'T', typeOf)).toBe(true);
    expect(holdsOnlyPlainReferencesTo({ 'Fn::GetAtt': ['Cr', 'X'] }, 'Cr', typeOf)).toBe(false);
  });

  const cases: Array<[string, unknown, boolean]> = [];
  for (const [refName, ref] of REFERENCES) {
    for (const [containerName, build] of CONTAINERS) {
      for (const [sibName, sib] of SAFE_SIBLINGS) {
        cases.push([`${refName} as ${containerName} beside ${sibName}`, build(ref, sib), true]);
      }
      for (const [sibName, sib] of UNSAFE_SIBLINGS) {
        cases.push([`${refName} as ${containerName} beside ${sibName}`, build(ref, sib), false]);
      }
    }
  }
  it.each(cases)('%s', (_name, value, expected) => {
    expect(holdsOnlyPlainReferencesTo(value, 'T', typeOf)).toBe(expected);
  });

  it('needs a reference to the replaced resource itself', () => {
    expect(holdsOnlyPlainReferencesTo({ M: { Ref: 'Other' } }, 'T', typeOf)).toBe(false);
    expect(holdsOnlyPlainReferencesTo({ M: 'arn' }, 'T', typeOf)).toBe(false);
    expect(holdsOnlyPlainReferencesTo([], 'T', typeOf)).toBe(false);
    expect(holdsOnlyPlainReferencesTo('T', 'T', typeOf)).toBe(false);
  });

  it('a reference inside a Fn::Join / Fn::Sub of public parts counts (go-to-k/cdkd#8609)', () => {
    expect(
      holdsOnlyPlainReferencesTo({ M: { 'Fn::Join': ['', [{ Ref: 'T' }]] } }, 'T', typeOf)
    ).toBe(true);
    expect(holdsOnlyPlainReferencesTo({ M: { 'Fn::Sub': '${T.Arn}' } }, 'T', typeOf)).toBe(true);
  });

  it.each<[string, unknown]>([
    ['a Fn::Sub variable map holding a parameter', { 'Fn::Sub': ['${V}-${T}', { V: { Ref: 'Param' } }] }],
    [
      'a Fn::Sub variable map holding a credential attribute',
      { 'Fn::Sub': ['${V}-${T}', { V: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] } }] },
    ],
    ['a string Fn::Sub carrying a dynamic reference', { 'Fn::Sub': '{{resolve:ssm-secure:/p}}-${T}' }],
    [
      'an array Fn::Sub template carrying a dynamic reference',
      { 'Fn::Sub': ['{{resolve:ssm-secure:/p}}-${T}', {}] },
    ],
    ['a Fn::Join delimiter carrying a dynamic reference', { 'Fn::Join': ['{{resolve:ssm:/x}}', [{ Ref: 'T' }, 'a']] }],
    ['a Fn::Sub of a parameter placeholder', { 'Fn::Sub': '${Param}-${T}' }],
    ['a Fn::Sub of a credential placeholder', { 'Fn::Sub': '${Key.SecretAccessKey}-${T}' }],
  ])('%s keeps the exclusion (go-to-k/cdkd#8609)', (_name, value) => {
    expect(holdsOnlyPlainReferencesTo({ M: value }, 'T', typeOf)).toBe(false);
  });

  it('a reference inside any other intrinsic is not plain', () => {
    expect(
      holdsOnlyPlainReferencesTo({ M: { 'Fn::Select': [0, [{ Ref: 'T' }]] } }, 'T', typeOf)
    ).toBe(false);
    expect(holdsOnlyPlainReferencesTo({ M: { 'Fn::If': ['C', { Ref: 'T' }, 'x'] } }, 'T', typeOf)).toBe(
      false
    );
  });
});

describe('every write-only create-only whole property raises the ceiling through a member reference', () => {
  // The population: top-level keys both create-only and write-only (or
  // create-only and unreadable) in the committed snapshots.
  const population: Array<[string, string]> = [];
  for (const [type, paths] of CREATE_ONLY_PATHS_SNAPSHOT) {
    const whole = new Set(paths.filter((p) => p.length === 1).map((p) => p[0]!));
    const writeOnly = new Set(
      [...(WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []), ...(UNREADABLE_CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? [])]
        .filter((p) => p.length === 1)
        .map((p) => p[0]!)
    );
    for (const key of whole) if (writeOnly.has(key)) population.push([type, key]);
  }

  it('the population is non-trivial and holds the #8603 instance', () => {
    expect(population.length).toBeGreaterThan(100);
    expect(population).toContainEqual([
      'AWS::KinesisFirehose::DeliveryStream',
      'KinesisStreamSourceConfiguration',
    ]);
  });

  it('a member reference raises the ceiling and a built member does not, for every unclassified key', () => {
    const calc = new DiffCalculator();
    const rules = (calc as unknown as { replacementRules: { isClassified(t: string, k: string): boolean } })
      .replacementRules;
    const member = { M: { 'Fn::GetAtt': ['T', 'Arn'] }, R: { 'Fn::GetAtt': ['Other', 'Arn'] } };
    const built = { M: { 'Fn::GetAtt': ['T', 'Arn'] }, R: { 'Fn::Select': [0, ['a']] } };
    let checked = 0;
    for (const [type, key] of population) {
      if (rules.isClassified(type, key)) continue;
      const paths = new Map([[type, { whole: new Set([key]), unconfirmable: new Set([key]) }]]);
      const ask = (value: unknown): boolean =>
        calc.syntheticCeiling(type, key, paths, {
          value,
          upstreams: ['T'],
          typeOf,
          writeOnlyThroughReferences: true,
        }).requiresReplacement;
      expect([type, key, ask(member)]).toEqual([type, key, true]);
      expect([type, key, ask(built)]).toEqual([type, key, false]);
      checked++;
    }
    expect(checked).toBeGreaterThan(100);
  });
});
