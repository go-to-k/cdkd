/**
 * A trimmed binding must not leave a secret's text unmasked (go-to-k/cdkd#9406): a print-only
 * needle also masks its trimmed spelling, a resolved padded secret prints masked trimmed too, and a
 * nested child binding the trimmed text of a parent's secret pair gets the trimmed pair, so its
 * state holds the expression (the maintainer chose recording the pair over refusing).
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  maskSecretsInText,
  recordLogOnlyParameterValue,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import { recordSecretResolution } from '../../../src/deployment/secret-redaction/recording.js';
import { plaintextIndexOf } from '../../../src/deployment/secret-redaction/certified-positions.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { refuseLiteralNoEcho } from '../../../src/synthesis/transient-stack-values.js';
import { maskLegacyTaintedRowOutputs } from '../../../src/deployment/legacy-row-output-mask.js';
import { noEchoParameterValueSeed } from '../../../src/deployment/outputs-export-alias.js';

const EXPR = '{{resolve:secretsmanager:prod/db:SecretString:::}}';
const tpl = (type: string): CloudFormationTemplate =>
  ({ Parameters: { P: { Type: type } }, Resources: {} }) as unknown as CloudFormationTemplate;

describe('print-only needles cover the trimmed spelling (#9406)', () => {
  it.each([' hunter2-pw ', '\thunter2-pw', 'hunter2-pw\n'])(
    '%j masks the text a parameter binds from it',
    (needle) => {
      const bag: RecordedSecretValues = new Map();
      recordLogOnlyParameterValue(bag, needle);
      expect(maskSecretsInText('value=hunter2-pw;', bag)).not.toContain('hunter2-pw');
      expect(maskSecretsInText(`value=${needle};`, bag)).not.toContain('hunter2-pw');
    }
  );

  it('records nothing for a whitespace-only value', () => {
    const bag: RecordedSecretValues = new Map();
    recordLogOnlyParameterValue(bag, '   ');
    expect(maskSecretsInText('a   b', bag)).toBe('a   b');
  });
});

describe('a padded secret passed to a nested stack (#9406)', () => {
  const childReads = async (given: string, pairs: Array<[string, string]>, type = 'String') => {
    const inherited: RecordedSecretValues = new Map(pairs);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const template = tpl(type);
    const parameters = await resolver.resolveParameters(template, { P: given }, { inheritedSecrets: inherited });
    const recordedSecretValues: RecordedSecretValues = new Map();
    const context = { template, resources: {}, parameters, recordedSecretValues, inheritedSecrets: inherited };
    const value = await resolver.resolve({ Ref: 'P' }, context as never);
    return { value, inherited, recordedSecretValues };
  };

  it.each(['String', 'AWS::EC2::VPC::Id'])(
    'binds a %s parameter given a padded secret trimmed, and the child redacts what it holds',
    async (type) => {
      const { value, inherited, recordedSecretValues } = await childReads(' s3cret-value\n', [
        [' s3cret-value\n', EXPR],
      ], type);
      expect(value).toBe('s3cret-value');
      expect(inherited.get('s3cret-value')).toBe(EXPR);
      expect(redactSecretsForState({ V: value }, recordedSecretValues)).toEqual({ V: EXPR });
      expect(maskSecretsInText('got s3cret-value', recordedSecretValues)).not.toContain('s3cret');
    }
  );

  it('cuts literal frame whitespace from the expression, so it re-resolves to the trimmed text', async () => {
    const frame = ' port:q7-s3cret ';
    const { value, inherited, recordedSecretValues } = await childReads(frame, [
      [frame, ' port:{{resolve:ssm-secure:/p}} '],
    ]);
    expect(value).toBe('port:q7-s3cret');
    expect(inherited.get('port:q7-s3cret')).toBe('port:{{resolve:ssm-secure:/p}}');
    expect(redactSecretsForState({ V: value }, recordedSecretValues)).toEqual({
      V: 'port:{{resolve:ssm-secure:/p}}',
    });
  });

  it('records the cut occurrence of a padded secret whose other occurrence survives', async () => {
    const secret = ' marker-s3cret';
    const { value, recordedSecretValues } = await childReads(`${secret} X${secret} Y`, [[secret, EXPR]]);
    expect(value).toBe('marker-s3cret X marker-s3cret Y');
    expect(redactSecretsForState({ V: value }, recordedSecretValues)).not.toEqual({ V: value });
    expect(maskSecretsInText(String(value), recordedSecretValues)).not.toContain('s3cret');
  });

  it('refuses when the trimmed text already maps to another expression', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(
        tpl('String'),
        { P: ' s3cret-value ' },
        {
          inheritedSecrets: new Map([
            [' s3cret-value ', EXPR],
            ['s3cret-value', '{{resolve:secretsmanager:other:SecretString:::}}'],
          ]),
        }
      )
    ).rejects.toThrow(/cannot map the trimmed text back to one/);
  });

  it('binds a padded value around an unpadded secret, which stays matchable', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(
        tpl('String'),
        { P: '  s3cret-value \n' },
        { inheritedSecrets: new Map([['s3cret-value', EXPR]]) }
      )
    ).resolves.toEqual({ P: 's3cret-value' });
  });

  it('keeps the type refusal for a list that shreds a comma-bearing secret', async () => {
    const secret = '{"user":"root","pass":"hunter2"}';
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(
        tpl('CommaDelimitedList'),
        { P: secret },
        { inheritedSecrets: new Map([[secret, EXPR]]) }
      )
    ).rejects.toThrow(/declared 'Type: CommaDelimitedList'/);
  });
});

describe('a legacy nested row whose child condition reads a padded passed value (#9406)', () => {
  const CHILD = {
    Parameters: { Mixed: { Type: 'String' }, Env: { Type: 'String' } },
    Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] } },
    Resources: {},
    Outputs: { Picked: { Value: { 'Fn::If': ['IsProd', { Ref: 'Mixed' }, 'literal'] } } },
  } as unknown as CloudFormationTemplate;
  const row = { TemplateURL: 'child.json', Parameters: { Mixed: 'pin/{{resolve:ssm-secure:/a}}', Env: ' prod\n' } };

  it('masks the output whichever way the binary that wrote the record bound the padded Env', () => {
    const state = {
      version: 19,
      region: 'us-east-1',
      stackName: 'S',
      resources: {
        Row: {
          physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/S/Row',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: structuredClone(row),
          attributes: { 'Outputs.Picked': 'pin/plain-legacy' },
          dependencies: [],
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const parent = {
      Resources: { Row: { Type: 'AWS::CloudFormation::Stack', Properties: structuredClone(row) } },
    } as unknown as CloudFormationTemplate;
    maskLegacyTaintedRowOutputs(state, parent, 'S', () => ({
      template: CHILD,
      identity: 'child',
      childTemplate: () => undefined,
    }));
    expect(state.resources['Row']!.attributes).toEqual({ 'Outputs.Picked': '***' });
  });
});

describe('a legacy row condition whose trimmed verdict picks the public branch (#9406)', () => {
  it('still masks the output the untrimmed binding took from the secret', () => {
    const child = {
      Parameters: { Mixed: { Type: 'String' }, Env: { Type: 'String' } },
      Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Env' }, 'prod'] } },
      Resources: {},
      Outputs: { Picked: { Value: { 'Fn::If': ['IsProd', 'literal', { Ref: 'Mixed' }] } } },
    } as unknown as CloudFormationTemplate;
    const row = { TemplateURL: 'child.json', Parameters: { Mixed: 'pin/{{resolve:ssm-secure:/a}}', Env: 'prod ' } };
    const state = {
      version: 19,
      region: 'us-east-1',
      stackName: 'S',
      resources: {
        Row: {
          physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/S/Row',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: structuredClone(row),
          attributes: { 'Outputs.Picked': 'pin/plain-legacy' },
          dependencies: [],
        },
      },
      outputs: {},
      lastModified: 0,
    } as unknown as StackState;
    const parent = {
      Resources: { Row: { Type: 'AWS::CloudFormation::Stack', Properties: structuredClone(row) } },
    } as unknown as CloudFormationTemplate;
    maskLegacyTaintedRowOutputs(state, parent, 'S', () => ({
      template: child,
      identity: 'child',
      childTemplate: () => undefined,
    }));
    expect(state.resources['Row']!.attributes).toEqual({ 'Outputs.Picked': '***' });
  });
});

describe('the NoEcho seed of an SSM-typed parameter given a padded name (#9406)', () => {
  it('does not record the bound SSM name as a needle', () => {
    const parameters = { S: { Type: 'AWS::SSM::Parameter::Value<String>', NoEcho: true } };
    const seed = noEchoParameterValueSeed(parameters, { S: '/app/name' }, undefined, { S: '  /app/name\n' });
    expect(maskSecretsInText('reads /app/name', seed)).toBe('reads /app/name');
  });
});



describe('a macro writing a padded NoEcho Default in (#9406)', () => {
  it('the whole trimmed value is a needle even when every member is below the floor', () => {
    expect(() =>
      refuseLiteralNoEcho(
        { Resources: {} },
        { Resources: { R: { Properties: { V: 'abc,def' } } } },
        [{ key: 'Pw', value: ' abc,def ' }],
        ['AWS::LanguageExtensions']
      )
    ).toThrow(/NoEcho parameter Pw/);
  });

  it.each([' s3cret-value ', 's3cret-value\n', '\ta-s3cret , b-s3cret '])(
    '%j: the trimmed text CloudFormation binds is refused too',
    (value) => {
      const trimmed = value.trim().split(',')[0]!.trim();
      expect(() =>
        refuseLiteralNoEcho(
          { Resources: {} },
          { Resources: { R: { Properties: { V: trimmed } } } },
          [{ key: 'Pw', value }],
          ['AWS::LanguageExtensions']
        )
      ).toThrow(/NoEcho parameter Pw/);
    }
  );
});

describe('a padded secret repeated in a list parameter (#9406)', () => {
  it('records the trimmed pair for a member trim that cuts one occurrence and keeps another', async () => {
    const secret = 's3cret-value ';
    const inherited: RecordedSecretValues = new Map([[secret, EXPR]]);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(tpl('CommaDelimitedList'), { P: `${secret},${secret}x` }, { inheritedSecrets: inherited })
    ).resolves.toEqual({ P: ['s3cret-value', 's3cret-value x'] });
    expect(inherited.get('s3cret-value')).toBe(EXPR);
  });

  it('binds a list whose members keep every occurrence whole', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(
        tpl('CommaDelimitedList'),
        { P: 'a,s3cret-value,b' },
        { inheritedSecrets: new Map([['s3cret-value', EXPR]]) }
      )
    ).resolves.toEqual({ P: ['a', 's3cret-value', 'b'] });
  });
});

describe('a re-resolution of a padded secret (#9406)', () => {
  it('prints the trimmed text a child or AWS holds masked, as drift and rollback replay print it', () => {
    const bag: RecordedSecretValues = new Map();
    recordSecretResolution(bag, EXPR, ' s3cret-value\n', { pairEvidence: true });
    expect(maskSecretsInText('aws holds s3cret-value', bag)).not.toContain('s3cret');
    expect(maskSecretsInText('state holds  s3cret-value\n', bag)).not.toContain('s3cret');
  });

  it('adds nothing for an unpadded secret', () => {
    const bag: RecordedSecretValues = new Map();
    recordSecretResolution(bag, EXPR, 's3cret-value', { pairEvidence: true });
    expect([...bag]).toEqual([['s3cret-value', EXPR]]);
  });
});

describe('the trimmed pair cuts only the frame whitespace the expression spells (#9406)', () => {
  it('keeps the secret own newline in the expression and cuts the frame one', async () => {
    const inherited: RecordedSecretValues = new Map([['s3cret-value\n\n', `${EXPR}\n`]]);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await resolver.resolveParameters(tpl('String'), { P: 's3cret-value\n\n' }, { inheritedSecrets: inherited });
    expect(inherited.get('s3cret-value')).toBe(EXPR);
  });
});

describe('a trimmed pair the child cannot use (#9406)', () => {
  it('refuses a padded secret a Number parameter coerces away', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(tpl('Number'), { P: ' 12345 ' }, { inheritedSecrets: new Map([[' 12345 ', EXPR]]) })
    ).rejects.toThrow(/declared 'Type: Number'/);
  });

  it('refuses a trimmed text below the needle floor inside a longer value', async () => {
    const inherited: RecordedSecretValues = new Map([[' abc', EXPR]]);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(tpl('String'), { P: ' abc:tail' }, { inheritedSecrets: inherited })
    ).rejects.toThrow(/cannot map the trimmed text back to one/);
    expect(inherited.has('abc')).toBe(false);
  });
});

describe('a resolved padded secret records the text AWS holds (#9406)', () => {
  it('redacts a readback echoing the trimmed text at any position', () => {
    const bag: RecordedSecretValues = new Map();
    recordSecretResolution(bag, EXPR, ' s3cret-value\n', { pairEvidence: true });
    expect(bag.get('s3cret-value')).toBe(EXPR);
    expect(redactSecretsForState({ Echo: 'v=s3cret-value' }, bag)).toEqual({ Echo: `v=${EXPR}` });
  });
});

describe('two padded secrets trimming to one text (#9406)', () => {
  it('refuses when they would pair it with different expressions', async () => {
    const other = '{{resolve:secretsmanager:other:SecretString:::}}';
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(
        tpl('String'),
        { P: ' s3cret-value-s3cret-value\n' },
        { inheritedSecrets: new Map([['s3cret-value\n', EXPR], [' s3cret-value', other]]) }
      )
    ).rejects.toThrow(/cannot map the trimmed text back to one/);
  });
});

describe('a trimmed text below the needle floor (#9406)', () => {
  it.each([
    ['String', ' abc'],
    ['CommaDelimitedList', ' abc:tail,abc'],
  ])('%s %j: refused, as only the parent set up handling for the unpadded length', async (type, given) => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(tpl(type), { P: given }, { inheritedSecrets: new Map([[' abc', EXPR]]) })
    ).rejects.toThrow(/NESTED_STACK_SECRET_PARAMETER_TYPE|cannot map|declared 'Type/);
  });
});

describe('the trimmed alias stays out of positioning (#9406)', () => {
  it('keeps two references resolving to one padded value apart', () => {
    const a = '{{resolve:secretsmanager:a:SecretString:::}}';
    const b = '{{resolve:secretsmanager:b:SecretString:::}}';
    const bag: RecordedSecretValues = new Map();
    recordSecretResolution(bag, a, ' s3cret-value\n', { pairEvidence: true });
    recordSecretResolution(bag, b, ' s3cret-value\n', { pairEvidence: true });
    const index = plaintextIndexOf(bag);
    // As without the alias: the map keeps the last reference's pair, and nothing turns conflicting.
    expect(index.has(a)).toBe(false);
    expect(index.get(b)).toBe(' s3cret-value\n');
    expect(bag.get('s3cret-value')).toBe(a);
  });
});

describe('a resolution without pair evidence (a pinned old version on rollback) (#9406)', () => {
  it('still records the trimmed text as a pair, and positioning still skips it', () => {
    const a = '{{resolve:secretsmanager:a:SecretString::v1:}}';
    const bag: RecordedSecretValues = new Map();
    recordSecretResolution(bag, a, ' s3cret-value\n', { pairEvidence: false });
    expect(redactSecretsForState({ Attr: 'v=s3cret-value' }, bag)).toEqual({ Attr: `v=${a}` });
    expect(plaintextIndexOf(bag).get(a)).toBe(' s3cret-value\n');
  });
});
