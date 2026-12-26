/**
 * A trimmed binding must not leave a secret's text unmasked (go-to-k/cdkd#9406): a print-only
 * needle also masks its trimmed spelling, and a secret whose own value is padded cannot reach a
 * nested child, which would bind text no needle maps back to its reference.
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
  it.each(['String', 'AWS::EC2::VPC::Id'])(
    'refuses a %s parameter whose secret value is itself padded',
    async (type) => {
      const secret = ' s3cret-value ';
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      const outcome = resolver.resolveParameters(
        tpl(type),
        { P: secret },
        { inheritedSecrets: new Map([[secret, EXPR]]) }
      );
      await expect(outcome).rejects.toThrow(/begins or ends with whitespace/);
      await expect(outcome).rejects.not.toThrow(/s3cret-value/);
    }
  );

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

describe('the padded-secret refusal decides by pair, not by count (#9406)', () => {
  it('refuses when the trim cuts one occurrence of a padded secret and keeps another', async () => {
    const secret = ' marker-s3cret';
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(
        tpl('String'),
        { P: `${secret} X${secret} Y` },
        { inheritedSecrets: new Map([[secret, EXPR]]) }
      )
    ).rejects.toThrow(/begins or ends with whitespace/);
  });
});

describe('the padded-secret refusal around a padded frame (#9406)', () => {
  it('refuses a frame pair the trim cuts, even with an unpadded sub-floor secret inside', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(
        tpl('String'),
        { P: ' port:q7 ' },
        { inheritedSecrets: new Map([[' port:q7 ', ' port:{{resolve:ssm-secure:/p}} ']]) }
      )
    ).rejects.toThrow(/the value or the secret itself begins or ends with whitespace/);
  });

  it('binds a padded value whose padded secret survives the trim inside it', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(
        tpl('String'),
        { P: ' y s3cret-value  x ' },
        { inheritedSecrets: new Map([[' s3cret-value ', EXPR]]) }
      )
    ).resolves.toEqual({ P: 'y s3cret-value  x' });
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
  it('refuses when the member trim cuts one occurrence and keeps another', async () => {
    const secret = 's3cret-value ';
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(
        tpl('CommaDelimitedList'),
        { P: `${secret},${secret}x` },
        { inheritedSecrets: new Map([[secret, EXPR]]) }
      )
    ).rejects.toThrow(/NESTED_STACK_SECRET_PARAMETER_TYPE|declared 'Type: CommaDelimitedList'/);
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
