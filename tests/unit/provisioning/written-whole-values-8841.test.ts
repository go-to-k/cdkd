/**
 * go-to-k/cdkd#8841: an SDK provider declares `wroteWholeValuesAt` only for a value its own command
 * input carried whole; a held credential copy's holder is proven off only by such a declaration.
 * Each case asserts the command the provider sent beside what it declared.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { UpdateSecretCommand } from '@aws-sdk/client-secrets-manager';
import { PutParameterCommand } from '@aws-sdk/client-ssm';
import { UpdateFunctionConfigurationCommand } from '@aws-sdk/client-lambda';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    secretsManager: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    ssm: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    lambda: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    sts: { send: () => Promise.resolve({ Account: '123456789012' }) },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { sentValuesOf } from '../../../src/provisioning/sent-whole-values.js';
import { SecretsManagerSecretProvider } from '../../../src/provisioning/providers/secretsmanager-secret-provider.js';
import { SSMParameterProvider } from '../../../src/provisioning/providers/ssm-parameter-provider.js';
import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';

const inputOf = <T>(command: new (...args: never[]) => T): Record<string, unknown> => {
  const calls = mockSend.mock.calls.filter((c) => c[0] instanceof command);
  expect(calls).toHaveLength(1);
  return (calls[0]![0] as { input: Record<string, unknown> }).input;
};

describe('providers declare only what their command wrote whole (#8841)', () => {
  beforeEach(() => {
    mockSend.mockResolvedValue({});
  });

  describe('AWS::SecretsManager::Secret', () => {
    const ARN = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s-AbCdEf';

    it('a dropped SecretString with a changed Description sends none and declares nothing', async () => {
      const result = await new SecretsManagerSecretProvider().update(
        'Secret',
        ARN,
        'AWS::SecretsManager::Secret',
        { Name: 's', Description: 'b' },
        { Name: 's', Description: 'a', SecretString: 'held-key-value' }
      );
      const input = inputOf(UpdateSecretCommand);
      expect(input).not.toHaveProperty('SecretString');
      expect(input['Description']).toBe('b');
      expect(result.wroteWholeValuesAt).toBeUndefined();
    });

    it('a changed SecretString is sent whole and declared', async () => {
      const result = await new SecretsManagerSecretProvider().update(
        'Secret',
        ARN,
        'AWS::SecretsManager::Secret',
        { Name: 's', SecretString: 'other' },
        { Name: 's', SecretString: 'held-key-value' }
      );
      expect(inputOf(UpdateSecretCommand)['SecretString']).toBe('other');
      expect(result.wroteWholeValuesAt).toEqual([['SecretString']]);
    });

    it('the value it sent is attached off the result, for a check against a held key only', async () => {
      const result = await new SecretsManagerSecretProvider().update(
        'Secret',
        'arn:s',
        'AWS::SecretsManager::Secret',
        { Name: 's', SecretString: 'other' },
        { Name: 's', SecretString: 'held-key-value' }
      );
      expect(sentValuesOf(result)).toEqual({ SecretString: 'other' });
      expect(JSON.stringify(result)).not.toContain('other');
    });

    it('sending no SecretString attaches nothing', async () => {
      const result = await new SecretsManagerSecretProvider().update(
        'Secret',
        'arn:s',
        'AWS::SecretsManager::Secret',
        { Name: 's', Description: 'a', SecretString: 'held-key-value' },
        { Name: 's', SecretString: 'held-key-value' }
      );
      expect(sentValuesOf(result)).toBeUndefined();
    });
  });

  it('AWS::SSM::Parameter: PutParameter carries Value whole, and Value is declared', async () => {
    const result = await new SSMParameterProvider().update(
      'Param',
      '/app/k',
      'AWS::SSM::Parameter',
      { Name: '/app/k', Type: 'String', Value: 'other', Description: 'b' },
      { Name: '/app/k', Type: 'String', Value: 'other', Description: 'a' }
    );
    expect(inputOf(PutParameterCommand)['Value']).toBe('other');
    expect(result.wroteWholeValuesAt).toEqual([['Value']]);
  });

  describe('AWS::Lambda::Function', () => {
    const ROLE = 'arn:aws:iam::123456789012:role/exec';
    const prime = (): void => {
      mockSend
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({ Configuration: { LastUpdateStatus: 'Successful' } })
        .mockResolvedValueOnce({ Configuration: { FunctionName: 'fn' } });
    };

    it('a configuration update carrying Environment declares it written', async () => {
      prime();
      const result = await new LambdaFunctionProvider().update(
        'Fn',
        'fn',
        'AWS::Lambda::Function',
        { Role: ROLE, Environment: { Variables: { T: 'other' } } },
        { Role: ROLE, Environment: { Variables: { T: 'held-key-value' } } }
      );
      expect(inputOf(UpdateFunctionConfigurationCommand)['Environment']).toEqual({
        Variables: { T: 'other' },
      });
      expect(result.wroteWholeValuesAt).toEqual([['Environment']]);
    });

    it('an Environment without Variables attaches the {Variables: {}} it actually sent', async () => {
      prime();
      const result = await new LambdaFunctionProvider().update(
        'Fn',
        'fn',
        'AWS::Lambda::Function',
        { Role: ROLE, Environment: {} },
        { Role: ROLE, Environment: { Variables: { T: 'held-key-value' } } }
      );
      expect(inputOf(UpdateFunctionConfigurationCommand)['Environment']).toEqual({ Variables: {} });
      expect(sentValuesOf(result)).toEqual({ Environment: { Variables: {} } });
    });

    it('a code-only update sends no configuration and declares nothing', async () => {
      mockSend.mockResolvedValue({ Configuration: { FunctionName: 'fn', LastUpdateStatus: 'Successful' } });
      const env = { Variables: { T: 'held-key-value' } };
      const result = await new LambdaFunctionProvider().update(
        'Fn',
        'fn',
        'AWS::Lambda::Function',
        { Role: ROLE, Environment: env, Tags: [{ Key: 'k', Value: 'b' }] },
        { Role: ROLE, Environment: env, Tags: [{ Key: 'k', Value: 'a' }] }
      );
      expect(
        mockSend.mock.calls.some((c) => c[0] instanceof UpdateFunctionConfigurationCommand)
      ).toBe(false);
      expect(result.wroteWholeValuesAt).toBeUndefined();
      expect(sentValuesOf(result)).toBeUndefined();
    });
  });
});
