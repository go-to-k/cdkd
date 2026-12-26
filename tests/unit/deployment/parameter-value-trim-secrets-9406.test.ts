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
