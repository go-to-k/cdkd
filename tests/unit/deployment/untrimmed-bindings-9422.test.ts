import { describe, expect, it } from 'vite-plus/test';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  mayBindPadded,
  paddedBindingsOf,
  paddingOfText,
  untrimmedValues,
} from '../../../src/deployment/untrimmed-bindings.js';
import {
  changesAroundPadding,
  paddedRows,
  paddingBetween,
  sameAroundPadding,
  withoutPaddedRows,
} from '../../../src/deployment/padded-comparison.js';
import type { ResourceChange } from '../../../src/types/state.js';
import { numberParameterText } from '../../../src/deployment/scalar-coerce.js';

const PADS = [' ', '\t', '\n', '\r\n', ' \t\n '];

describe('the binding records the padding it trims (#9422)', () => {
  it.each(PADS.flatMap((lead) => PADS.map((trail) => [lead, trail] as const)))(
    '%j + value + %j',
    async (lead, trail) => {
      const template = {
        Parameters: {
          D: { Type: 'String', Default: `${lead}d${trail}` },
          S: { Type: 'String' },
          N: { Type: 'Number', Default: `${lead}5${trail}` },
          L: { Type: 'CommaDelimitedList', Default: `${lead}a , b${trail}` },
        },
        Resources: {},
      };
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      const bound = await resolver.resolveParameters(template as never, { S: `${lead}s${trail}` });
      expect({ ...bound }).toEqual({ D: 'd', S: 's', N: 5, L: ['a', 'b'] });
      const padding = paddedBindingsOf(bound)!;
      // A Number's text is padded too, though its value takes none back.
      expect([...padding.keys()].sort()).toEqual(['D', 'N', 'S']);
      expect(padding.get('D')).toEqual({ lead, trail });
      expect({ ...untrimmedValues(bound, padding) }).toEqual({
        D: `${lead}d${trail}`,
        S: `${lead}s${trail}`,
        N: 5,
        L: ['a', 'b'],
      });
      const given = await resolver.resolveParameters(
        template as never,
        { S: `${lead}s${trail}` },
        { asGiven: true }
      );
      expect({ ...given }).toEqual({ D: `${lead}d${trail}`, S: `${lead}s${trail}`, N: 5, L: ['a', 'b'] });
      expect(mayBindPadded(template, undefined)).toBe(true);
    }
  );

  it('keeps a Unicode space and records nothing for an unpadded text', async () => {
    const nbsp = String.fromCharCode(0x00a0);
    expect(paddingOfText(`${nbsp}x`)).toBeUndefined();
    expect(paddingOfText('x')).toBeUndefined();
    expect(paddingOfText('   ')).toEqual({ lead: '   ', trail: '' });
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const bound = await resolver.resolveParameters(
      { Parameters: { D: { Type: 'String', Default: 'd' } }, Resources: {} } as never
    );
    expect(paddedBindingsOf(bound)).toBeUndefined();
    expect(mayBindPadded({ Parameters: { D: { Default: 'd' } } }, { S: 's' })).toBe(false);
  });

  it('copies the values, never writes into them', () => {
    const values = { A: 'a' };
    const out = untrimmedValues(values, new Map([['A', { lead: ' ', trail: '' }]]));
    expect(values).toEqual({ A: 'a' });
    expect(out['A']).toBe(' a');
    expect(untrimmedValues(values, undefined)).not.toBe(values);
  });
});

const change = (
  changeType: ResourceChange['changeType'],
  paths: string[],
  extra: Partial<ResourceChange> = {}
): ResourceChange => ({
  logicalId: 'F',
  changeType,
  resourceType: 'T',
  propertyChanges: paths.map((path) => ({
    path,
    oldValue: 'v\n',
    newValue: 'v',
    requiresReplacement: path === 'C',
  })),
  ...extra,
});

describe('changes compared around the padding (#9422)', () => {
  it.each([
    ['unchanged untrimmed: no change', ['C', 'M'], change('NO_CHANGE', []), [], 'NO_CHANGE'],
    ['a row both find stays', ['C', 'M'], change('UPDATE', ['M']), ['M'], 'UPDATE'],
    ['every row both find stays', ['C'], change('UPDATE', ['C']), ['C'], 'UPDATE'],
    ['a row only the untrimmed side finds: no change', ['C'], change('UPDATE', ['M']), [], 'NO_CHANGE'],
  ] as const)('%s', async (_name, now, untrimmed, left, type) => {
    const settled: string[] = [];
    const changes = await changesAroundPadding({
      now: async () => new Map([['F', change('UPDATE', [...now])]]),
      untrimmed: async () => new Map([['F', untrimmed]]),
      settle: async (_id, key) => void settled.push(key),
    });
    expect(changes.get('F')!.propertyChanges!.map((row) => row.path)).toEqual(left);
    expect(changes.get('F')!.changeType).toBe(type);
    expect(settled.sort()).toEqual(now.filter((path) => !left.includes(path as never)).sort());
  });

  it('keeps a row whose sides differ by more than whitespace: a real change', () => {
    const real = change('UPDATE', ['C']);
    real.propertyChanges![0]!.oldValue = 'blue';
    real.propertyChanges![0]!.newValue = 'green';
    expect(paddedRows(new Map([['F', real]]), new Map([['F', change('NO_CHANGE', [])]])).size).toBe(0);
  });

  it('keeps an attribute change and a nested heal, and leaves a create or a failed comparison', async () => {
    const now = new Map([
      ['F', change('UPDATE', ['C'], { attributeChanges: [{ attribute: 'DeletionPolicy', oldValue: 'a', newValue: 'b' }] })],
    ]);
    const rows = paddedRows(now, new Map([['F', change('NO_CHANGE', [])]]));
    expect(withoutPaddedRows(new Map(now), rows).get('F')!.changeType).toBe('UPDATE');
    expect(paddedRows(new Map([['F', change('CREATE', [])]]), new Map([['F', change('NO_CHANGE', [])]])).size).toBe(0);
    const kept = await changesAroundPadding({
      now: async () => new Map([['F', change('UPDATE', ['C'])]]),
      untrimmed: async () => undefined,
    });
    expect(kept.get('F')!.propertyChanges!.map((row) => row.path)).toEqual(['C']);
  });

  it.each([
    ['x\n', 'x', true],
    [Buffer.from('#!/bin/sh\nx\n').toString('base64'), Buffer.from('#!/bin/sh\nx').toString('base64'), true],
    [`z${Buffer.from('abcdefgh\n').toString('base64')}`, `z${Buffer.from('abcdefgh').toString('base64')}`, true],
    [Buffer.from(' x ').toString('base64'), Buffer.from('x').toString('base64'), true],
    [
      Buffer.from('#!/bin/sh\necho \u001b[32m app \n').toString('base64'),
      Buffer.from('#!/bin/sh\necho \u001b[32m app').toString('base64'),
      true,
    ],
    ['DEMO X', 'DEMOX', true],
    ['x', 'y', false],
    ['{{resolve:ssm:/p}}', 'value', false],
  ] as const)('%j and %j differ only by padding: %s', (a, b, same) => {
    expect(sameAroundPadding(a, b)).toBe(same);
  });
});

describe('a derived text built from a padded secret (#9422)', () => {
  it('renders a reference back to the padded plaintext it stands for, not its trimmed alias', async () => {
    const { recordSecretResolution } = await import('../../../src/deployment/secret-redaction/recording.js');
    const { addDerivedSecretText } = await import('../../../src/deployment/secret-redaction/consumed-references.js');
    const { flattenDerivedSecretText } = await import('../../../src/deployment/secret-redaction/derived-secret-leaves.js');
    const expression = '{{resolve:secretsmanager:app:SecretString:long::}}';
    const secrets = new Map<string, string>();
    recordSecretResolution(secrets, expression, ' padded-secret-value\n', { pairEvidence: true });
    expect(secrets.get('padded-secret-value')).toBe(expression);
    addDerivedSecretText(secrets, 'x- padded-secret-value\n-y');
    expect(flattenDerivedSecretText({ V: `x-${expression}-y` }, secrets)).toEqual({ V: '***' });
  });
});

describe('only the whitespace the binding trimmed is ignored (#9422)', () => {
  it('keeps a real change that only differs by other whitespace', () => {
    expect(sameAroundPadding('a b', 'ab', '\t')).toBe(false);
    expect(sameAroundPadding('a\tb', 'ab', '\t')).toBe(true);
    expect(paddingBetween({ P: '\ta b\tab', Q: 'x' }, { P: 'a b\tab', Q: 'x' })).toBe('\t');
    const real = change('UPDATE', ['C']);
    real.propertyChanges![0]!.oldValue = 'a b';
    real.propertyChanges![0]!.newValue = 'ab';
    expect(paddedRows(new Map([['F', real]]), new Map([['F', change('NO_CHANGE', [])]]), '\t').size).toBe(0);
  });
});

describe("a Number parameter's text (#9422)", () => {
  it('is the trimmed text, and the untrimmed one only for a comparison of what an earlier cdkd bound', () => {
    const template = { Parameters: { N: { Type: 'Number', Default: ' 05 ' }, S: { Type: 'Number' } }, Resources: {} };
    expect([...numberParameterText(template as never, { S: '\t07\n' })]).toEqual([
      ['N', '05'],
      ['S', '07'],
    ]);
    expect([...numberParameterText(template as never, { S: '\t07\n' }, true)]).toEqual([
      ['N', ' 05 '],
      ['S', '\t07\n'],
    ]);
  });
});

describe("a padded secret's trimmed alias (#9422)", () => {
  it('is no position: the expression still stands for the padded plaintext', async () => {
    const { recordSecretResolution } = await import('../../../src/deployment/secret-redaction/recording.js');
    const { plaintextIndexOf } = await import('../../../src/deployment/secret-redaction/certified-positions.js');
    const expression = '{{resolve:secretsmanager:app:SecretString:long::}}';
    const secrets = new Map<string, string>();
    recordSecretResolution(secrets, expression, ' padded-secret-value\n', { pairEvidence: true });
    expect(secrets.get('padded-secret-value')).toBe(expression);
    expect(plaintextIndexOf(secrets).get(expression)).toBe(' padded-secret-value\n');
  });
});

describe('an SSM-typed parameter whose value has surrounding whitespace (#9422)', () => {
  it.each([
    ['AWS::SSM::Parameter::Value<String>', 'v-9422'],
    ['AWS::SSM::Parameter::Value<AWS::EC2::Image::Id>', 'v-9422'],
  ])('%s binds the trimmed value and records its padding', async (type, bound) => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    resolver.resolveSSMParameter = async () => ({ value: ' v-9422\n', type: 'String' });
    const template = {
      Parameters: { P: { Type: type, Default: '/app/p' } },
      Resources: { F: { Type: 'AWS::SNS::Topic', Properties: { DisplayName: { Ref: 'P' } } } },
    };
    const values = await resolver.resolveParameters(template as never);
    expect(values['P']).toBe(bound);
    expect(paddedBindingsOf(values)?.get('P')).toEqual({ lead: ' ', trail: '\n' });
  });
});
