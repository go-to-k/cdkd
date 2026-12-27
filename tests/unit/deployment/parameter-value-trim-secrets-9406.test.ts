/**
 * A trimmed text must not leave a secret unmasked (go-to-k/cdkd#9406): a print-only needle also
 * masks its trimmed spelling, a macro writing a NoEcho Default in is refused in its trimmed spelling,
 * a legacy row's conditions read a padded value as unknown, a nested child's condition scope masks
 * the trimmed text of a parent's secret, and a list member trim that cuts a secret refuses.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), setLevel: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { getLogger } from '../../../src/utils/logger.js';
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
  it('records the trimmed pair when the member trim cuts one occurrence and keeps another', async () => {
    const secret = 's3cret-value ';
    const inherited: RecordedSecretValues = new Map([[secret, EXPR]]);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(tpl('CommaDelimitedList'), { P: `${secret},${secret}x` }, {
        inheritedSecrets: inherited,
      })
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

describe('a trimmed pair the child cannot use (#9406)', () => {
  it('refuses a padded secret a Number parameter coerces away', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(tpl('Number'), { P: ' 12345 ' }, { inheritedSecrets: new Map([[' 12345 ', EXPR]]) })
    ).rejects.toThrow(/declared 'Type: Number'/);
  });


});

describe('a trimmed text below the needle floor (#9406)', () => {
  it.each([['CommaDelimitedList', ' abc:tail,abc']])('%s %j: refused, as only the parent set up handling for the unpadded length', async (type, given) => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(tpl(type), { P: given }, { inheritedSecrets: new Map([[' abc', EXPR]]) })
    ).rejects.toThrow(/NESTED_STACK_SECRET_PARAMETER_TYPE|cannot map|declared 'Type/);
  });
});


describe('a padded secret passed to a nested stack String parameter (#9406)', () => {
  it('binds it trimmed and records the trimmed pair, so the child still redacts it (#9422)', async () => {
    const secret = ' s3cret-value\n';
    const inherited: RecordedSecretValues = new Map([[secret, EXPR]]);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    await expect(
      resolver.resolveParameters(tpl('String'), { P: secret }, { inheritedSecrets: inherited })
    ).resolves.toEqual({ P: 's3cret-value' });
    expect(inherited.get('s3cret-value')).toBe(EXPR);
  });
});

describe("a nested child's condition over a padded parent secret (#9406)", () => {
  it('decides over the trimmed text and prints it masked', async () => {
    const secret = ' s3cret-value ';
    const template = {
      Parameters: { Pin: { Type: 'String' } },
      Conditions: { IsIt: { 'Fn::Equals': [{ Ref: 'Pin' }, 's3cret-value'] } },
      Resources: {},
    } as unknown as CloudFormationTemplate;
    const inheritedSecrets: RecordedSecretValues = new Map([[secret, EXPR]]);
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const parameters = await resolver.resolveParameters(template, { Pin: secret }, { inheritedSecrets });
    const debug = getLogger().debug as unknown as { mock: { calls: unknown[][] } };
    debug.mock.calls.length = 0;
    const conditions = await resolver.evaluateConditions({
      template,
      resources: {},
      parameters,
      inheritedSecrets,
      suppliedParameterTexts: { Pin: secret },
    });
    expect({ ...conditions }).toEqual({ IsIt: true });
    expect(debug.mock.calls.flat().map(String).join('\n')).not.toContain('s3cret-value');
  });
});
