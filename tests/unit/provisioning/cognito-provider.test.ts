import { deleteChangedNothing } from '../../../src/provisioning/delete-started.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-cognito-identity-provider', async () => {
  const actual = await vi.importActual('@aws-sdk/client-cognito-identity-provider');
  return {
    ...actual,
    CognitoIdentityProviderClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

const { childLogger } = vi.hoisted(() => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  };
  return { childLogger };
});

vi.mock('../../../src/utils/logger.js', () => {
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import {
  InvalidParameterException,
  ResourceNotFoundException,
} from '@aws-sdk/client-cognito-identity-provider';
import { CognitoUserPoolProvider } from '../../../src/provisioning/providers/cognito-provider.js';
import {
  FORGED_CTRL,
  FORGED_QUOTE,
  expectWithheld,
} from './pasteable-aws-command-assert.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import {
  isIamPropagationError,
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';

/**
 * Must throw if the call resolves; a `.catch(...) as Error` would let a success flow into message
 * assertions.
 */
async function rejectionOf(call: Promise<unknown>): Promise<Error> {
  try {
    await call;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected an Error rejection, got ${typeof error}: ${String(error)}`);
  }
  throw new Error('expected the call to REJECT, but it resolved successfully');
}

describe('CognitoUserPoolProvider', () => {
  let provider: CognitoUserPoolProvider;


  beforeEach(() => {
    vi.clearAllMocks();
    provider = new CognitoUserPoolProvider();
  });

  describe('create', () => {
    it('should create user pool and return UserPoolId as physicalId with attributes', async () => {
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Id: 'us-east-1_abc123',
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        },
      });

      const result = await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
        UserPoolName: 'my-user-pool',
      });

      expect(result.physicalId).toBe('us-east-1_abc123');
      expect(result.attributes).toEqual({
        Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        ProviderName: 'cognito-idp.us-east-1.amazonaws.com/us-east-1_abc123',
        ProviderURL: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_abc123',
        UserPoolId: 'us-east-1_abc123',
      });
      expect(mockSend).toHaveBeenCalledTimes(1);

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.constructor.name).toBe('CreateUserPoolCommand');
    });

    it('should pass PoolName as UserPoolName', async () => {
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Id: 'us-east-1_abc123',
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        },
      });

      await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
        UserPoolName: 'custom-pool-name',
      });

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.input.PoolName).toBe('custom-pool-name');
    });

    it('should use logicalId as PoolName when UserPoolName is not provided', async () => {
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Id: 'us-east-1_abc123',
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        },
      });

      await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {});

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.input.PoolName).toBe('MyUserPool');
    });

    it('should throw ProvisioningError on failure', async () => {
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          UserPoolName: 'my-pool',
        })
      ).rejects.toThrow('Failed to create Cognito User Pool MyUserPool');
    });

    it('should forward Policies.SignInPolicy alongside PasswordPolicy (#1380)', async () => {
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Id: 'us-east-1_abc123',
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        },
      });

      await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
        Policies: {
          PasswordPolicy: { MinimumLength: 12 },
          SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] },
        },
      });

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.input.Policies).toEqual({
        PasswordPolicy: { MinimumLength: 12 },
        SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] },
      });
    });

    it('should forward Policies when only SignInPolicy is present (#1380)', async () => {
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Id: 'us-east-1_abc123',
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        },
      });

      await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
        Policies: {
          SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'] },
        },
      });

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.input.Policies).toEqual({
        SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'] },
      });
    });
  });

  describe('update', () => {
    it('should update user pool (Policies, MfaConfiguration, etc.)', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        },
      });

      const result = await provider.update(
        'MyUserPool',
        'us-east-1_abc123',
        'AWS::Cognito::UserPool',
        {
          Policies: {
            PasswordPolicy: {
              MinimumLength: 12,
              RequireUppercase: true,
            },
          },
          MfaConfiguration: 'OPTIONAL',
        },
        {
          Policies: {
            PasswordPolicy: {
              MinimumLength: 8,
              RequireUppercase: false,
            },
          },
          MfaConfiguration: 'OFF',
        }
      );

      expect(result.physicalId).toBe('us-east-1_abc123');
      expect(result.wasReplaced).toBe(false);
      expect(result.attributes).toEqual({
        Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        ProviderName: 'cognito-idp.us-east-1.amazonaws.com/us-east-1_abc123',
        ProviderURL: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_abc123',
        UserPoolId: 'us-east-1_abc123',
      });
      expect(mockSend).toHaveBeenCalledTimes(2);

      const updateCall = mockSend.mock.calls[0][0];
      expect(updateCall.constructor.name).toBe('UpdateUserPoolCommand');
      expect(updateCall.input.UserPoolId).toBe('us-east-1_abc123');
      expect(updateCall.input.Policies).toEqual({
        PasswordPolicy: {
          MinimumLength: 12,
          RequireUppercase: true,
        },
      });
      expect(updateCall.input.MfaConfiguration).toBe('OPTIONAL');

      const describeCall = mockSend.mock.calls[1][0];
      expect(describeCall.constructor.name).toBe('DescribeUserPoolCommand');
    });

    it('should forward Policies.SignInPolicy on update (#1380)', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        },
      });

      await provider.update(
        'MyUserPool',
        'us-east-1_abc123',
        'AWS::Cognito::UserPool',
        {
          Policies: {
            PasswordPolicy: { MinimumLength: 12 },
            SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] },
          },
        },
        {
          Policies: {
            PasswordPolicy: { MinimumLength: 8 },
          },
        }
      );

      const updateCall = mockSend.mock.calls[0][0];
      expect(updateCall.input.Policies).toEqual({
        PasswordPolicy: { MinimumLength: 12 },
        SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] },
      });
    });

    it('adds a new custom attribute via AddCustomAttributes (Schema in-place add)', async () => {
      mockSend.mockResolvedValueOnce({
        UserPool: {
          SchemaAttributes: [{ Name: 'custom:tenantId', AttributeDataType: 'String', Mutable: true }],
        },
      });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        },
      });

      await provider.update(
        'MyUserPool',
        'us-east-1_abc123',
        'AWS::Cognito::UserPool',
        {
          Schema: [
            { Name: 'tenantId', AttributeDataType: 'String', Mutable: true },
            { Name: 'region', AttributeDataType: 'String', Mutable: true },
          ],
        },
        {
          Schema: [{ Name: 'tenantId', AttributeDataType: 'String', Mutable: true }],
        }
      );

      const addCall = mockSend.mock.calls.find(
        (call: unknown[]) =>
          (call[0] as { constructor: { name: string } }).constructor.name ===
          'AddCustomAttributesCommand'
      );
      expect(addCall).toBeDefined();
      expect(addCall![0].input.UserPoolId).toBe('us-east-1_abc123');
      expect(addCall![0].input.CustomAttributes).toEqual([
        { Name: 'region', AttributeDataType: 'String', Mutable: true },
      ]);
    });

    it('does not call AddCustomAttributes when the Schema is unchanged', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        },
      });

      await provider.update(
        'MyUserPool',
        'us-east-1_abc123',
        'AWS::Cognito::UserPool',
        { Schema: [{ Name: 'tenantId', AttributeDataType: 'String', Mutable: true }] },
        { Schema: [{ Name: 'tenantId', AttributeDataType: 'String', Mutable: true }] }
      );

      const addCall = mockSend.mock.calls.find(
        (call: unknown[]) =>
          (call[0] as { constructor: { name: string } }).constructor.name ===
          'AddCustomAttributesCommand'
      );
      expect(addCall).toBeUndefined();
    });

    it('throws ResourceUpdateNotSupportedError when an existing custom attribute is removed', async () => {
      await expect(
        provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { Schema: [{ Name: 'tenantId', AttributeDataType: 'String', Mutable: true }] },
          {
            Schema: [
              { Name: 'tenantId', AttributeDataType: 'String', Mutable: true },
              { Name: 'level', AttributeDataType: 'Number', Mutable: false },
            ],
          }
        )
      ).rejects.toMatchObject({ name: 'ResourceUpdateNotSupportedError' });
      expect(mockSend.mock.calls.map(([command]) => command.constructor.name)).toEqual([
        'DescribeUserPoolCommand',
      ]);
    });

    it('throws ResourceUpdateNotSupportedError when an existing custom attribute is modified', async () => {
      await expect(
        provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { Schema: [{ Name: 'tenantId', AttributeDataType: 'String', Mutable: false }] },
          { Schema: [{ Name: 'tenantId', AttributeDataType: 'String', Mutable: true }] }
        )
      ).rejects.toMatchObject({ name: 'ResourceUpdateNotSupportedError' });
      expect(mockSend.mock.calls.map(([command]) => command.constructor.name)).toEqual([
        'DescribeUserPoolCommand',
      ]);
    });

    it('the immutable-Schema rejection points at --replace --force-stateful-recreation (UserPool is stateful)', async () => {
      await expect(
        provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { Schema: [{ Name: 'tenantId', AttributeDataType: 'String', Mutable: true }] },
          {
            Schema: [
              { Name: 'tenantId', AttributeDataType: 'String', Mutable: true },
              { Name: 'level', AttributeDataType: 'Number', Mutable: false },
            ],
          }
        )
      ).rejects.toThrow(/--replace --force-stateful-recreation/);
      expect(mockSend.mock.calls.map(([command]) => command.constructor.name)).toEqual([
        'DescribeUserPoolCommand',
      ]);
    });

    it('throws on a Schema entry with no Name (malformed template), not a silent skip', async () => {
      await expect(
        provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { Schema: [{ AttributeDataType: 'String', Mutable: true }] },
          { Schema: [] }
        )
      ).rejects.toThrow(/Schema attribute with no Name/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    describe('a rollback revert dropping a custom attribute the forward deploy added (go-to-k/cdkd#6375)', () => {
      const forward = {
        Policies: { PasswordPolicy: { MinimumLength: 12 } },
        Schema: [
          { Name: 'team', AttributeDataType: 'String', Mutable: true },
          { Name: 'level', AttributeDataType: 'Number' },
        ],
      };
      const reverted = {
        Policies: { PasswordPolicy: { MinimumLength: 8 } },
        Schema: [{ Name: 'team', AttributeDataType: 'String', Mutable: true }],
      };
      const sent = (name: string): Array<Record<string, unknown>> =>
        mockSend.mock.calls
          .filter((c: unknown[]) => (c[0] as { constructor: { name: string } }).constructor.name === name)
          .map((c: unknown[]) => (c[0] as { input: Record<string, unknown> }).input);

      beforeEach(() => {
        mockSend.mockImplementation((command: { constructor: { name: string } }) =>
          Promise.resolve(
            command.constructor.name === 'DescribeUserPoolCommand'
              ? { UserPool: { Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123' } }
              : {}
          )
        );
      });
      afterEach(() => {
        mockSend.mockReset();
      });

      it('applies the rest, keeps the attribute, and records the Schema the pool holds', async () => {
        const result = await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          reverted,
          forward,
          { replayingState: true }
        );

        expect(sent('UpdateUserPoolCommand')[0]?.['Policies']).toMatchObject({
          PasswordPolicy: { MinimumLength: 8 },
        });
        expect(sent('AddCustomAttributesCommand')).toEqual([]);
        expect(result.effectiveProperties?.['Schema']).toEqual(forward.Schema);
        expect(result.effectiveProperties?.['Policies']).toEqual(reverted.Policies);
        expect(childLogger.warn).toHaveBeenCalledWith(
          expect.stringContaining("removed attribute 'level'")
        );
      });

      it('still adds what the revert adds, and records the old attributes first, then the added ones', async () => {
        const tier = { Name: 'tier', AttributeDataType: 'String', Mutable: true };
        const result = await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { ...reverted, Schema: [...reverted.Schema, tier] },
          forward,
          { replayingState: true }
        );

        expect(sent('AddCustomAttributesCommand')).toEqual([
          { UserPoolId: 'us-east-1_abc123', CustomAttributes: [tier] },
        ]);
        expect(result.effectiveProperties?.['Schema']).toEqual([...forward.Schema, tier]);
      });

      it('drift --revert keeps the refusal: its previous side is the AWS-shaped readback', async () => {
        const readback = {
          ...reverted,
          Schema: [
            { Name: 'sub', AttributeDataType: 'String', Mutable: false, Required: true },
            { Name: 'email', AttributeDataType: 'String', Mutable: true, Required: false },
            { Name: 'custom:team', AttributeDataType: 'String', Mutable: true, Required: false },
          ],
        };
        await expect(
          provider.update(
            'MyUserPool',
            'us-east-1_abc123',
            'AWS::Cognito::UserPool',
            forward,
            readback,
            { desiredFromAwsReadback: true }
          )
        ).rejects.toMatchObject({ name: 'ResourceUpdateNotSupportedError' });
        expect(sent('UpdateUserPoolCommand')).toEqual([]);
        expect(sent('AddCustomAttributesCommand')).toEqual([]);
      });

      it('on the template path refuses before sending the password policy', async () => {
        await expect(
          provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', reverted, forward)
        ).rejects.toMatchObject({ name: 'ResourceUpdateNotSupportedError' });
        expect(sent('UpdateUserPoolCommand')).toEqual([]);
      });
    });

    it('should send a renamed UserPoolName as PoolName (issue #5358)', async () => {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        },
      });

      await provider.update(
        'MyUserPool',
        'us-east-1_abc123',
        'AWS::Cognito::UserPool',
        {
          UserPoolName: 'new-pool-name',
          MfaConfiguration: 'OFF',
        },
        {
          UserPoolName: 'old-pool-name',
          MfaConfiguration: 'OFF',
        }
      );

      const updateCall = mockSend.mock.calls[0][0];
      expect(updateCall.input.PoolName).toBe('new-pool-name');
    });
  });

  describe('delete', () => {
    it('without removeProtection, goes straight to DeleteUserPool (no Describe / Update)', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.delete('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool');

      expect(mockSend).toHaveBeenCalledTimes(1);
      const deleteCall = mockSend.mock.calls[0][0];
      expect(deleteCall.constructor.name).toBe('DeleteUserPoolCommand');
      expect(deleteCall.input.UserPoolId).toBe('us-east-1_abc123');
    });

    it('should handle ResourceNotFoundException gracefully', async () => {
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ $metadata: {}, message: 'not found' })
      );

      await provider.delete('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool');

      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('with removeProtection=true and templated DeletionProtection=ACTIVE, flips before delete', async () => {
      mockSend
        .mockResolvedValueOnce({ UserPool: { DeletionProtection: 'ACTIVE' } })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      await provider.delete(
        'MyUserPool',
        'us-east-1_abc123',
        'AWS::Cognito::UserPool',
        { DeletionProtection: 'ACTIVE' },
        { removeProtection: true }
      );

      expect(mockSend).toHaveBeenCalledTimes(3);
      expect(mockSend.mock.calls[0][0].constructor.name).toBe('DescribeUserPoolCommand');
      const updateCall = mockSend.mock.calls[1][0];
      expect(updateCall.constructor.name).toBe('UpdateUserPoolCommand');
      expect(updateCall.input.DeletionProtection).toBe('INACTIVE');
      const deleteCall = mockSend.mock.calls[2][0];
      expect(deleteCall.constructor.name).toBe('DeleteUserPoolCommand');
    });

    it('should throw ProvisioningError on unexpected failure', async () => {
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        provider.delete('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool')
      ).rejects.toThrow('Failed to delete Cognito User Pool MyUserPool');
    });

    describe('a pool that still has a domain', () => {
      const refusal = () =>
        new InvalidParameterException({
          $metadata: {},
          message: 'User pool cannot be deleted. It has a domain configured that should be deleted first.',
        });
      const del = () =>
        rejectionOf(provider.delete('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool'));

      it.each([
        [{ Domain: 'my-prefix' }, 'my-prefix'],
        [{ CustomDomain: 'auth.example.com' }, 'auth.example.com'],
        [{ Domain: 'my-prefix', CustomDomain: 'auth.example.com' }, 'my-prefix, auth.example.com'],
      ])('names the domain and the way forward: %j', async (pool, shown) => {
        mockSend.mockRejectedValueOnce(refusal()).mockResolvedValueOnce({ UserPool: pool });
        const error = await del();
        const { message } = error;
        expect(message).toContain(`still has the domain ${shown}, and`);
        expect(message).toContain('take the domain out of the app and deploy, replace the pool');
        expect(deleteChangedNothing(error)).toBe(true);
      });

      it('masks a domain resolved from a secret', async () => {
        mockSend
          .mockRejectedValueOnce(refusal())
          .mockResolvedValueOnce({ UserPool: { Domain: 'hidden-prefix' } });
        const { message } = await rejectionOf(
          provider.delete('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', undefined, {
            maskSecrets: (text: string) => text.replaceAll('hidden-prefix', '***'),
          })
        );
        expect(message).toContain('***');
        expect(message).not.toContain('hidden-prefix');
      });

      it.each([
        ['the pool has none', () => mockSend.mockResolvedValueOnce({ UserPool: {} })],
        ['the read fails', () => mockSend.mockRejectedValueOnce(new Error('denied'))],
      ])('says nothing about a domain when %s', async (_label, answer) => {
        mockSend.mockRejectedValueOnce(refusal());
        answer();
        const error = await del();
        const { message } = error;
        expect(deleteChangedNothing(error)).toBe(false);
        expect(message).toContain('Failed to delete Cognito User Pool MyUserPool');
        expect(message).not.toContain('domain ');
      });

      it('reads nothing more on another failure', async () => {
        mockSend.mockRejectedValueOnce(new Error('Access Denied'));
        await del();
        expect(mockSend).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('SMS-role trust propagation reaches the engine classifier (#2901)', () => {
    const smsRoleError = () => {
      const error = new Error(
        'Role does not have a trust relationship allowing Cognito to assume the role'
      );
      error.name = 'InvalidSmsRoleTrustRelationshipException';
      return error;
    };

    const SMS_MFA_PROPS = {
      MfaConfiguration: 'ON',
      EnabledMfas: ['SMS_MFA'],
      SmsConfiguration: { SnsCallerArn: 'arn:aws:iam::1:role/UserPoolsmsRole' },
    };

    it('does NOT retry the SMS-role rejection in the inner control-plane loop', async () => {
      mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:p' } });
      mockSend.mockRejectedValueOnce(smsRoleError());
      mockSend.mockResolvedValueOnce({});

      const error = await rejectionOf(
        provider.create('UserIdentityUserPool', 'AWS::Cognito::UserPool', SMS_MFA_PROPS)
      );

      expect(mockSend).toHaveBeenCalledTimes(3);
      expect(mockSend.mock.calls[1][0].constructor.name).toBe('SetUserPoolMfaConfigCommand');
      expect(mockSend.mock.calls[2][0].constructor.name).toBe('DeleteUserPoolCommand');
      expect(error).toBeInstanceOf(ProvisioningError);
    });

    it('DOES retry its own transient class through the same loop', async () => {
      mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:p' } });
      mockSend.mockRejectedValueOnce(new Error('Please retry the request'));
      mockSend.mockResolvedValueOnce({});

      await provider.create('UserIdentityUserPool', 'AWS::Cognito::UserPool', SMS_MFA_PROPS);

      expect(mockSend).toHaveBeenCalledTimes(3);
      expect(mockSend.mock.calls[1][0].constructor.name).toBe('SetUserPoolMfaConfigCommand');
      expect(mockSend.mock.calls[2][0].constructor.name).toBe('SetUserPoolMfaConfigCommand');
    }, 15_000);

    it.each([
      ['CreateUserPool', () => mockSend.mockRejectedValueOnce(smsRoleError())],
      [
        'SetUserPoolMfaConfig',
        () => {
          mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:p' } });
          mockSend.mockRejectedValueOnce(smsRoleError());
          mockSend.mockResolvedValueOnce({});
        },
      ],
    ])('a rejection from %s stays IAM-propagation-classifiable once wrapped', async (_site, prime) => {
      prime();

      const error = await rejectionOf(
        provider.create('UserIdentityUserPool', 'AWS::Cognito::UserPool', SMS_MFA_PROPS)
      );

      expect(isIamPropagationError(error.message)).toBe(true);
      expect(isRetryableTransientError(error, error.message)).toBe(true);
    });

    it('a rejection on the UPDATE path stays classifiable too', async () => {
      mockSend.mockImplementation((command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'SetUserPoolMfaConfigCommand') {
          return Promise.reject(smsRoleError());
        }
        return Promise.resolve({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:p' } });
      });

      try {
        const error = await rejectionOf(
          provider.update(
            'UserIdentityUserPool',
            'us-east-1_abc123',
            'AWS::Cognito::UserPool',
            SMS_MFA_PROPS,
            { MfaConfiguration: 'OFF' }
          )
        );

        expect(error.message).toContain('does not have a trust relationship allowing');
        expect(isIamPropagationError(error.message)).toBe(true);
        expect(isRetryableTransientError(error, error.message)).toBe(true);

        const mfaSends = mockSend.mock.calls.filter(
          (c: unknown[]) =>
            (c[0] as { constructor: { name: string } }).constructor.name ===
            'SetUserPoolMfaConfigCommand'
        );
        expect(mfaSends).toHaveLength(1);
      } finally {
        // `vi.clearAllMocks()` does not drop an implementation, so reset it or it answers every
        // later test.
        mockSend.mockReset();
      }
      // Explicit timeout: if a regression retries inside the provider, it sleeps 1s + 2s, and the
      // 5s default would report a timeout, not the failed assertion.
    }, 20_000);
  });

  // The double needs `$fault` / `$metadata` to count as AWS-authored; AWS's text then survives
  // only in the cause chain.
  describe('SMS-role sns:Publish propagation reaches the engine classifier (#5809)', () => {
    const AWS_TEXT = 'Role does not have permission to publish with SNS';
    const accessPolicyError = () =>
      Object.assign(new Error(AWS_TEXT), {
        name: 'InvalidSmsRoleAccessPolicyException',
        $fault: 'client',
        $metadata: { httpStatusCode: 400 },
      });
    const SMS_MFA_PROPS = {
      MfaConfiguration: 'ON',
      EnabledMfas: ['SMS_MFA'],
      SmsConfiguration: { SnsCallerArn: 'arn:aws:iam::1:role/UserPoolsmsRole' },
    };
    const assertClassified = (error: Error) => {
      expect(error.message).not.toContain(AWS_TEXT);
      expect(isIamPropagationError(retryClassificationText(error))).toBe(true);
      expect(isRetryableTransientError(error, retryClassificationText(error))).toBe(true);
    };

    it.each([
      ['CreateUserPool', 1, () => mockSend.mockRejectedValueOnce(accessPolicyError())],
      [
        'SetUserPoolMfaConfig',
        3,
        () => {
          mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:p' } });
          mockSend.mockRejectedValueOnce(accessPolicyError());
          mockSend.mockResolvedValueOnce({});
        },
      ],
    ])('a create rejection from %s is classified, with no inner retry', async (_site, calls, prime) => {
      prime();
      const error = await rejectionOf(
        provider.create('UserIdentityUserPool', 'AWS::Cognito::UserPool', SMS_MFA_PROPS)
      );
      assertClassified(error);
      expect(mockSend).toHaveBeenCalledTimes(calls);
    });

    it('an UPDATE-path rejection is classified, with one SetUserPoolMfaConfig', async () => {
      mockSend.mockImplementation((command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'SetUserPoolMfaConfigCommand') {
          return Promise.reject(accessPolicyError());
        }
        return Promise.resolve({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:p' } });
      });
      try {
        const error = await rejectionOf(
          provider.update(
            'UserIdentityUserPool',
            'us-east-1_abc123',
            'AWS::Cognito::UserPool',
            SMS_MFA_PROPS,
            { MfaConfiguration: 'OFF' }
          )
        );
        assertClassified(error);
        const mfaSends = mockSend.mock.calls.filter(
          (c: unknown[]) =>
            (c[0] as { constructor: { name: string } }).constructor.name ===
            'SetUserPoolMfaConfigCommand'
        );
        expect(mfaSends).toHaveLength(1);
      } finally {
        mockSend.mockReset();
      }
    }, 20_000);
  });

  describe('backfill properties (#609)', () => {
    describe('KeyConfiguration and IssuerConfiguration', () => {
      const KEY = {
        KeyType: 'CUSTOMER_MANAGED_KEY',
        KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/k',
      };
      const ISSUER = { Type: 'UPDATED' };

      it('forwards both to CreateUserPool', async () => {
        mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_kc', Arn: 'arn' } });

        await provider.create('Pool', 'AWS::Cognito::UserPool', {
          KeyConfiguration: KEY,
          IssuerConfiguration: ISSUER,
        });

        const input = mockSend.mock.calls[0]![0].input;
        expect(input.KeyConfiguration).toEqual(KEY);
        expect(input.IssuerConfiguration).toEqual(ISSUER);
      });

      it('forwards both to UpdateUserPool', async () => {
        mockSend
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({ UserPool: { Arn: 'arn' } });

        await provider.update(
          'Pool',
          'us-east-1_kc',
          'AWS::Cognito::UserPool',
          { KeyConfiguration: KEY, IssuerConfiguration: ISSUER },
          {}
        );

        const input = mockSend.mock.calls[0]![0].input;
        expect(input.KeyConfiguration).toEqual(KEY);
        expect(input.IssuerConfiguration).toEqual(ISSUER);
      });

      it('are not create-only: a changed block updates in place', async () => {
        mockSend
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({ UserPool: { Arn: 'arn' } });

        const result = await provider.update(
          'Pool',
          'us-east-1_kc',
          'AWS::Cognito::UserPool',
          { KeyConfiguration: { KeyType: 'AWS_OWNED_KEY' }, IssuerConfiguration: { Type: 'ORIGINAL' } },
          { KeyConfiguration: KEY, IssuerConfiguration: ISSUER }
        );

        expect(result.wasReplaced).toBe(false);
      });
    });

    describe('DcrConfiguration', () => {
      const DCR = {
        EnableStatus: 'Enabled',
        OpenDcrEnabled: true,
        AuthenticatedGrantTypes: ['client_credentials'],
        AllowedScopes: ['openid'],
      };
      const updateInput = async (
        properties: Record<string, unknown>,
        previous: Record<string, unknown>
      ): Promise<Record<string, unknown>> => {
        mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({ UserPool: { Arn: 'arn' } });
        await provider.update('Pool', 'us-east-1_dcr', 'AWS::Cognito::UserPool', properties, previous);
        return mockSend.mock.calls[0]![0].input;
      };

      it('forwards the block to CreateUserPool', async () => {
        mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_dcr', Arn: 'arn' } });
        await provider.create('Pool', 'AWS::Cognito::UserPool', { DcrConfiguration: DCR });
        expect(mockSend.mock.calls[0]![0].input.DcrConfiguration).toEqual(DCR);
      });

      it('forwards a declared block to UpdateUserPool, empty included', async () => {
        expect((await updateInput({ DcrConfiguration: DCR }, {})).DcrConfiguration).toEqual(DCR);
        mockSend.mockClear();
        expect((await updateInput({ DcrConfiguration: {} }, { DcrConfiguration: DCR })).DcrConfiguration).toEqual({});
      });

      it('turns registration off when the template drops a declared block', async () => {
        const input = await updateInput({ UserPoolName: 'p' }, { UserPoolName: 'p', DcrConfiguration: DCR });
        expect(input.DcrConfiguration).toEqual({ EnableStatus: 'Disabled' });
      });

      it('a downgrade to LITE that drops the block sends the reset in the same call', async () => {
        const input = await updateInput(
          { UserPoolTier: 'LITE' },
          { UserPoolTier: 'ESSENTIALS', DcrConfiguration: DCR }
        );
        expect(input.UserPoolTier).toBe('LITE');
        expect(input.DcrConfiguration).toEqual({ EnableStatus: 'Disabled' });
      });

      it('sends a read-back Disabled block on a LITE pool verbatim', async () => {
        const readBack = {
          EnableStatus: 'Disabled',
          OpenDcrEnabled: false,
          AllowedScopes: ['openid'],
          AuthenticatedGrantTypes: ['client_credentials'],
        };
        const input = await updateInput(
          { UserPoolTier: 'LITE', DcrConfiguration: readBack },
          { UserPoolTier: 'LITE', DcrConfiguration: { EnableStatus: 'Enabled' } }
        );
        expect(input.DcrConfiguration).toEqual(readBack);
      });

      it('sends nothing when neither side declares it', async () => {
        const input = await updateInput({ UserPoolName: 'p' }, { UserPoolName: 'q' });
        expect(input).not.toHaveProperty('DcrConfiguration');
      });
    });

    describe('AcrConfiguration', () => {
      const DEFAULTS = {
        Level1: { AcrValue: 'urn:cognito:loa:1' },
        Level2: { AcrValue: 'urn:cognito:loa:2' },
        Level3: { AcrValue: 'urn:cognito:loa:3' },
        Level4: { AcrValue: 'urn:cognito:loa:4' },
      };
      const CUSTOM = {
        Level1: { AcrValue: 'urn:example:l1' },
        Level3: { AcrValue: 'urn:example:l3' },
      };
      const updateInput = async (
        properties: Record<string, unknown>,
        previous: Record<string, unknown>
      ): Promise<Record<string, unknown>> => {
        mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({ UserPool: { Arn: 'arn' } });
        await provider.update('Pool', 'us-east-1_acr', 'AWS::Cognito::UserPool', properties, previous);
        return mockSend.mock.calls[0]![0].input;
      };
      const createInput = async (
        properties: Record<string, unknown>
      ): Promise<Record<string, unknown>> => {
        mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_acr', Arn: 'arn' } });
        await provider.create('Pool', 'AWS::Cognito::UserPool', properties);
        return mockSend.mock.calls[0]![0].input;
      };

      it('forwards the custom levels to CreateUserPool', async () => {
        expect((await createInput({ AcrConfiguration: CUSTOM })).AcrConfiguration).toEqual(CUSTOM);
      });

      it('drops default-named levels from CreateUserPool, and sends nothing when no level is custom', async () => {
        const mixed = { ...DEFAULTS, Level3: { AcrValue: 'urn:example:l3' } };
        expect((await createInput({ AcrConfiguration: mixed })).AcrConfiguration).toEqual({
          Level3: { AcrValue: 'urn:example:l3' },
        });
        mockSend.mockClear();
        expect(
          await createInput({ UserPoolTier: 'LITE', AcrConfiguration: DEFAULTS })
        ).not.toHaveProperty('AcrConfiguration');
      });

      it('forwards the custom levels to UpdateUserPool', async () => {
        expect((await updateInput({ AcrConfiguration: CUSTOM }, {})).AcrConfiguration).toEqual(CUSTOM);
      });

      it('sends no AcrConfiguration when the template drops it: the omission resets every custom level', async () => {
        const input = await updateInput(
          { UserPoolName: 'p' },
          { UserPoolName: 'p', AcrConfiguration: CUSTOM }
        );
        expect(input).not.toHaveProperty('AcrConfiguration');
      });

      it('sends the read-back all-default shape as no AcrConfiguration, so a LITE pool accepts the write', async () => {
        const input = await updateInput(
          { UserPoolTier: 'LITE', AcrConfiguration: DEFAULTS },
          { UserPoolTier: 'LITE', AcrConfiguration: DEFAULTS }
        );
        expect(input).not.toHaveProperty('AcrConfiguration');
      });

      it('sends only the still-custom level of a read-back shape', async () => {
        const readBack = { ...DEFAULTS, Level2: { AcrValue: 'urn:example:l2' } };
        const input = await updateInput({ AcrConfiguration: readBack }, { AcrConfiguration: CUSTOM });
        expect(input.AcrConfiguration).toEqual({ Level2: { AcrValue: 'urn:example:l2' } });
      });

      it('is not create-only: a changed block updates in place', async () => {
        mockSend.mockResolvedValueOnce({}).mockResolvedValueOnce({ UserPool: { Arn: 'arn' } });
        const result = await provider.update(
          'Pool',
          'us-east-1_acr',
          'AWS::Cognito::UserPool',
          { AcrConfiguration: { Level2: { AcrValue: 'urn:example:l2' } } },
          { AcrConfiguration: CUSTOM }
        );
        expect(result.wasReplaced).toBe(false);
      });
    });

    describe('UserPoolTier', () => {
      it('rides on CreateUserPool', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:tier' },
        });

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          UserPoolTier: 'PLUS',
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.constructor.name).toBe('CreateUserPoolCommand');
        expect(createCall.input.UserPoolTier).toBe('PLUS');
      });

      it('rides on UpdateUserPool', async () => {
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:tier' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { UserPoolTier: 'ESSENTIALS' },
          {}
        );

        const updateCall = mockSend.mock.calls[0][0];
        expect(updateCall.constructor.name).toBe('UpdateUserPoolCommand');
        expect(updateCall.input.UserPoolTier).toBe('ESSENTIALS');
      });
    });

    describe('EnabledMfas via SetUserPoolMfaConfig', () => {
      it('maps each factor to its MFA-config sub-block on create', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:mfa' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: ['SMS_MFA', 'SOFTWARE_TOKEN_MFA', 'EMAIL_OTP'],
          SmsConfiguration: { SnsCallerArn: 'arn:aws:iam::1:role/sms' },
        });

        expect(mockSend).toHaveBeenCalledTimes(2);
        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.constructor.name).toBe('CreateUserPoolCommand');
        expect(createCall.input.EnabledMfas).toBeUndefined();

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.UserPoolId).toBe('us-east-1_abc123');
        expect(mfaCall.input.MfaConfiguration).toBe('OPTIONAL');
        expect(mfaCall.input.SoftwareTokenMfaConfiguration).toEqual({ Enabled: true });
        expect(mfaCall.input.SmsMfaConfiguration).toEqual({
          SmsConfiguration: { SnsCallerArn: 'arn:aws:iam::1:role/sms' },
        });
        expect(mfaCall.input.EmailMfaConfiguration).toBeDefined();
      });

      it("threads the template's MfaConfiguration into SetUserPoolMfaConfig (not reset to OFF)", async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:mfa' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          MfaConfiguration: 'ON',
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
        });

        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.constructor.name).toBe('CreateUserPoolCommand');
        expect(createCall.input.MfaConfiguration).toBeUndefined();

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.MfaConfiguration).toBe('ON');
      });

      it('forwards MfaConfiguration to CreateUserPool when NO MFA factor is present (no SetUserPoolMfaConfig)', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:mfa' },
        });

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          MfaConfiguration: 'OFF',
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.constructor.name).toBe('CreateUserPoolCommand');
        expect(createCall.input.MfaConfiguration).toBe('OFF');
      });

      it('does NOT call SetUserPoolMfaConfig when no MFA props are present', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:none' },
        });

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          UserPoolName: 'plain-pool',
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(mockSend.mock.calls[0][0].constructor.name).toBe('CreateUserPoolCommand');
      });

      it('applies EnabledMfas via SetUserPoolMfaConfig on update', async () => {
        // The pre-read gate is a deliberate superset, so it probes here and the result goes
        // unused.
        mockSend.mockResolvedValueOnce({ MfaConfiguration: 'OFF' });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:upd' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { EnabledMfas: ['SOFTWARE_TOKEN_MFA'] },
          {}
        );

        expect(mockSend).toHaveBeenCalledTimes(4);
        expect(mockSend.mock.calls[0][0].constructor.name).toBe('GetUserPoolMfaConfigCommand');
        expect(mockSend.mock.calls[1][0].constructor.name).toBe('UpdateUserPoolCommand');
        const mfaCall = mockSend.mock.calls[2][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.SoftwareTokenMfaConfiguration).toEqual({ Enabled: true });
        expect(mockSend.mock.calls[3][0].constructor.name).toBe('DescribeUserPoolCommand');
      });
    });

    describe('EmailAuthenticationMessage / Subject', () => {
      it('map to EmailMfaConfiguration.Message/Subject on create', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:email' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: ['EMAIL_OTP'],
          EmailAuthenticationMessage: 'Your code is {####}',
          EmailAuthenticationSubject: 'Sign-in code',
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.EmailMfaConfiguration).toEqual({
          Message: 'Your code is {####}',
          Subject: 'Sign-in code',
        });
        expect(mfaCall.input.MfaConfiguration).toBe('OPTIONAL');
      });
    });

    describe('WebAuthn config', () => {
      it('maps WebAuthnRelyingPartyID/UserVerification to WebAuthnConfiguration', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:wa' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          WebAuthnRelyingPartyID: 'auth.example.com',
          WebAuthnUserVerification: 'preferred',
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.WebAuthnConfiguration).toEqual({
          RelyingPartyId: 'auth.example.com',
          UserVerification: 'preferred',
        });
        expect(mfaCall.input).toEqual({
          UserPoolId: 'us-east-1_abc123',
          MfaConfiguration: 'OFF',
          WebAuthnConfiguration: {
            RelyingPartyId: 'auth.example.com',
            UserVerification: 'preferred',
          },
        });
      });
    });

    describe('MfaConfiguration default on SetUserPoolMfaConfig', () => {
      it('defaults to OFF for a WebAuthn-only pool (no MFA factor enabled)', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:wa-only' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          WebAuthnRelyingPartyID: 'auth.example.com',
          WebAuthnUserVerification: 'required',
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.MfaConfiguration).toBe('OFF');
        expect(mfaCall.input.WebAuthnConfiguration).toEqual({
          RelyingPartyId: 'auth.example.com',
          UserVerification: 'required',
        });
      });

      it('defaults to OFF for a WebAuthn-only pool on update too', async () => {
        mockSend.mockResolvedValueOnce({ MfaConfiguration: 'OFF' });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:wa-upd' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { WebAuthnRelyingPartyID: 'auth.example.com' },
          {}
        );

        const mfaCall = mockSend.mock.calls[2][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.MfaConfiguration).toBe('OFF');
        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toBe('');
      });

      it('still defaults to OPTIONAL when a real MFA factor is enabled', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:soft' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.input.MfaConfiguration).toBe('OPTIONAL');
        expect(mfaCall.input.SoftwareTokenMfaConfiguration).toEqual({ Enabled: true });
      });

      it('defaults to OPTIONAL when a real factor rides alongside WebAuthn', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:mixed' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          // Not EMAIL_OTP: that also emits EmailMfaConfiguration, so it could not tell the two
          // halves of the condition apart.
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
          WebAuthnRelyingPartyID: 'auth.example.com',
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.input.MfaConfiguration).toBe('OPTIONAL');
      });

      it('lets an explicit ON win over the OPTIONAL default', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:explicit-on' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
          MfaConfiguration: 'ON',
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.input.MfaConfiguration).toBe('ON');
      });

      it('keeps OPTIONAL for an unrecognized EnabledMfas entry so AWS still refuses loudly', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:typo' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: ['SOFTWARE_TOKEN'],
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.input.MfaConfiguration).toBe('OPTIONAL');
        expect(mfaCall.input.SoftwareTokenMfaConfiguration).toBeUndefined();
      });

      it('warns which EnabledMfas entries it does not recognize', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:typo-warn' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: ['SOFTWARE_TOKEN', 'SOFTWARE_TOKEN_MFA'],
        });

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        // Keep the quotes: unquoted, the unrecognized `SOFTWARE_TOKEN` would also match as a
        // prefix of the recognized `SOFTWARE_TOKEN_MFA`.
        expect(warned).toContain('"SOFTWARE_TOKEN"');
        expect(warned).not.toContain('"SOFTWARE_TOKEN_MFA"');
      });

      it('does not warn when every EnabledMfas entry is recognized', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:no-warn' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: ['SOFTWARE_TOKEN_MFA', 'SMS_MFA', 'EMAIL_OTP'],
          SmsConfiguration: { SnsCallerArn: 'arn:aws:iam::123456789012:role/sms' },
        });

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toBe('');
      });

      it('keeps OPTIONAL when EnabledMfas is a scalar rather than a list', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:scalar' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: 'SOFTWARE_TOKEN_MFA',
          WebAuthnRelyingPartyID: 'auth.example.com',
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.MfaConfiguration).toBe('OPTIONAL');
        expect(mfaCall.input.SoftwareTokenMfaConfiguration).toBeUndefined();
      });

      it('warns that a non-list EnabledMfas enabled no factor', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:scalar-warn' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: 'SOFTWARE_TOKEN_MFA',
          WebAuthnRelyingPartyID: 'auth.example.com',
        });

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('(not a list)');
        expect(warned).toContain('MfaConfiguration is OPTIONAL');
      });

      it('still issues SetUserPoolMfaConfig for a scalar EnabledMfas on its own', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:scalar-only' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: 'SOFTWARE_TOKEN_MFA',
        });

        const mfaCall = mockSend.mock.calls.find(
          (c) => c[0].constructor.name === 'SetUserPoolMfaConfigCommand'
        );
        expect(mfaCall).toBeDefined();
        expect(mfaCall![0].input.MfaConfiguration).toBe('OPTIONAL');
      });

      it('keeps an explicit MfaConfiguration off CreateUserPool for a scalar EnabledMfas', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:scalar-on' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: 'SOFTWARE_TOKEN_MFA',
          MfaConfiguration: 'ON',
        });

        const createCall = mockSend.mock.calls[0][0];
        expect(createCall.constructor.name).toBe('CreateUserPoolCommand');
        expect(createCall.input.MfaConfiguration).toBeUndefined();
        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.MfaConfiguration).toBe('ON');
      });

      it('warns that the pool deploys MFA-disabled when an explicit OFF meets a dropped factor', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:scalar-off' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: 'SOFTWARE_TOKEN_MFA',
          MfaConfiguration: 'OFF',
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.input.MfaConfiguration).toBe('OFF');
        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('deploys with MFA DISABLED');
      });

      it('treats a null or empty-string EnabledMfas as absence, not as intent', async () => {
        for (const [arn, value] of [
          ['arn:null-mfa', null],
          ['arn:empty-mfa', ''],
        ] as const) {
          mockSend.mockClear();
          mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: arn } });
          mockSend.mockResolvedValueOnce({});

          await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            EnabledMfas: value,
            WebAuthnRelyingPartyID: 'auth.example.com',
          });

          const mfaCall = mockSend.mock.calls[1][0];
          expect(mfaCall.input.MfaConfiguration).toBe('OFF');
        }
      });

      it('issues no SetUserPoolMfaConfig at all for a null EnabledMfas on its own', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:null-only' },
        });

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: null,
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(mockSend.mock.calls[0][0].constructor.name).toBe('CreateUserPoolCommand');
      });

      it('names a non-list EnabledMfas by its JSON shape, not [object Object]', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:obj' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: { Ref: 'MfaParam' },
          WebAuthnRelyingPartyID: 'auth.example.com',
        });

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('{"Ref":"MfaParam"} (not a list)');
        expect(warned).not.toContain('[object Object]');
        expect(warned).toContain('AWS rejects');
      });

      it.each([
        ['SOFTWARE_TOKEN_MFA', {}],
        ['SMS_MFA', { SmsConfiguration: { SnsCallerArn: 'arn:aws:iam::123456789012:role/sms' } }],
        ['EMAIL_OTP', {}],
      ])(
        'warns that a dropped entry did not fail the call when a %s block is also sent',
        async (factor, extra) => {
          mockSend.mockResolvedValueOnce({
            UserPool: { Id: 'us-east-1_abc123', Arn: `arn:mixed-${factor}` },
          });
          mockSend.mockResolvedValueOnce({});

          await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            EnabledMfas: ['SOFTWARE_TOKEN', factor],
            ...extra,
          });

          const mfaCall = mockSend.mock.calls[1][0];
          expect(mfaCall.input.MfaConfiguration).toBe('OPTIONAL');
          const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
          expect(warned).toContain('silently ignored');
          expect(warned).not.toContain('AWS rejects');
        }
      );

      it('refuses before any call when a dropped entry rides beside a factor block under OFF', async () => {
        await expect(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            EnabledMfas: ['SOFTWARE_TOKEN_MFA', 'NOT_A_FACTOR'],
            MfaConfiguration: 'OFF',
          })
        ).rejects.toThrow('MfaConfiguration is OFF while an MFA factor is configured');

        expect(mockSend).not.toHaveBeenCalled();
      });

      it('names an undefined EnabledMfas member instead of leaving a blank gap', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:undef-member' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: [undefined],
        });

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('undefined');
        expect(warned).not.toContain('entries  do not map');
      });

      it('defaults to OFF for an EMPTY EnabledMfas array alongside WebAuthn', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:empty' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: [],
          WebAuthnRelyingPartyID: 'auth.example.com',
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.input.MfaConfiguration).toBe('OFF');
      });

      it('defaults to OPTIONAL for the SMS factor and carries SmsConfiguration', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:sms' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: ['SMS_MFA'],
          SmsConfiguration: { SnsCallerArn: 'arn:aws:iam::123456789012:role/sms' },
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.input.MfaConfiguration).toBe('OPTIONAL');
        expect(mfaCall.input.SmsMfaConfiguration).toEqual({
          SmsConfiguration: { SnsCallerArn: 'arn:aws:iam::123456789012:role/sms' },
        });
      });

      it('lets an explicit ON win over the OFF default', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:explicit-on' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          WebAuthnRelyingPartyID: 'auth.example.com',
          MfaConfiguration: 'ON',
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.input.MfaConfiguration).toBe('ON');
      });
    });

    describe('MfaConfiguration gate on UpdateUserPool (#1925)', () => {
      it('withholds MfaConfiguration from UpdateUserPool when an MFA factor is present', async () => {
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:gate' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { MfaConfiguration: 'OPTIONAL', EnabledMfas: ['SOFTWARE_TOKEN_MFA'] },
          {}
        );

        const updateCall = mockSend.mock.calls[0][0];
        expect(updateCall.constructor.name).toBe('UpdateUserPoolCommand');
        expect(updateCall.input.MfaConfiguration).toBeUndefined();

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.MfaConfiguration).toBe('OPTIONAL');
        expect(mfaCall.input.SoftwareTokenMfaConfiguration).toEqual({ Enabled: true });
      });

      it('withholds it for a mis-shaped EnabledMfas too (declaresFactor, no factor block)', async () => {
        mockSend.mockResolvedValueOnce({ UserPool: {} });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:gate-scalar' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { MfaConfiguration: 'ON', EnabledMfas: 'SOFTWARE_TOKEN_MFA' },
          {}
        );

        expect(mockSend.mock.calls[1][0].constructor.name).toBe('UpdateUserPoolCommand');
        expect(mockSend.mock.calls[1][0].input.MfaConfiguration).toBeUndefined();
        expect(mockSend.mock.calls[2][0].input.MfaConfiguration).toBe('ON');
      });

      it('still forwards MfaConfiguration to UpdateUserPool when NO MFA factor is present', async () => {
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:gate-off' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { MfaConfiguration: 'OFF' },
          {}
        );

        expect(mockSend).toHaveBeenCalledTimes(2);
        const updateCall = mockSend.mock.calls[0][0];
        expect(updateCall.constructor.name).toBe('UpdateUserPoolCommand');
        expect(updateCall.input.MfaConfiguration).toBe('OFF');
        expect(mockSend.mock.calls[1][0].constructor.name).toBe('DescribeUserPoolCommand');
      });
    });

    describe('malformed MfaConfiguration (#1925)', () => {
      it.each([
        ['null', null],
        ['an array', ['OPTIONAL']],
        ['an unresolved intrinsic', { Ref: 'MfaParam' }],
        ['a number', 1],
      ])('refuses %s on a template-path create, before CreateUserPool', async (_label, value) => {
        await expect(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            MfaConfiguration: value,
          })
        ).rejects.toThrow('AWS::Cognito::UserPool MfaConfiguration must be a non-empty string');

        expect(mockSend).not.toHaveBeenCalled();
      });

      it('wraps the refusal as a ProvisioningError, not a bare Error', async () => {
        await expect(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', { MfaConfiguration: null })
        ).rejects.toBeInstanceOf(ProvisioningError);
      });

      it('refuses a null even when no MFA-routed property is present', async () => {
        await expect(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            MfaConfiguration: null,
            SmsConfiguration: { SnsCallerArn: 'arn:aws:iam::123456789012:role/sms' },
          })
        ).rejects.toThrow('AWS::Cognito::UserPool MfaConfiguration must be a non-empty string');
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('still refuses on a create whose context sets replayingState: false', async () => {
        await expect(
          provider.create(
            'MyUserPool',
            'AWS::Cognito::UserPool',
            { MfaConfiguration: null },
            { replayingState: false }
          )
        ).rejects.toBeInstanceOf(ProvisioningError);
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('warns instead of refusing on a state replay, and takes the default', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:replay' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create(
          'MyUserPool',
          'AWS::Cognito::UserPool',
          { MfaConfiguration: null, EnabledMfas: ['SOFTWARE_TOKEN_MFA'] },
          { replayingState: true }
        );

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('AWS::Cognito::UserPool MfaConfiguration must be a non-empty');

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.MfaConfiguration).toBe('OPTIONAL');
      });

      it('refuses on a template-path update, before any AWS call', async () => {
        const error = await provider
          .update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', {
            MfaConfiguration: null,
          }, {})
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ProvisioningError);
        expect((error as Error).message).toMatch(
          /^AWS::Cognito::UserPool MfaConfiguration must be a non-empty string/
        );
        expect((error as Error).message).toContain('Nothing was applied to user pool us-east-1_abc123');
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('still refuses when the context carries both flags as false', async () => {
        await expect(
          provider.update(
            'MyUserPool',
            'us-east-1_abc123',
            'AWS::Cognito::UserPool',
            { MfaConfiguration: null },
            {},
            { replayingState: false, desiredFromAwsReadback: false }
          )
        ).rejects.toBeInstanceOf(ProvisioningError);
        expect(mockSend).not.toHaveBeenCalled();
      });

      it.each([
        ['a rollback revert arm (replayingState)', { replayingState: true }],
        ['cdkd drift --revert (desiredFromAwsReadback)', { desiredFromAwsReadback: true }],
      ])(
        'warns instead of refusing on %s, and drops it from UpdateUserPool',
        async (_label, context) => {
          mockSend.mockResolvedValueOnce({});
          mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:upd-null' } });

          await provider.update(
            'MyUserPool',
            'us-east-1_abc123',
            'AWS::Cognito::UserPool',
            { MfaConfiguration: null },
            {},
            context
          );

          const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
          expect(warned).toContain('AWS::Cognito::UserPool MfaConfiguration must be a non-empty');
          expect(mockSend.mock.calls[0][0].input.MfaConfiguration).toBeUndefined();
        }
      );

      it('treats an empty-string MfaConfiguration as absent, not as a wire value', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:blank-mfa-config' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          MfaConfiguration: '',
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
        });

        expect(mockSend.mock.calls[0][0].input.MfaConfiguration).toBeUndefined();
        expect(mockSend.mock.calls[1][0].input.MfaConfiguration).toBe('OPTIONAL');
      });

      it('passes a well-formed value through silently', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:ok-mfa-config' },
        });

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          MfaConfiguration: 'OFF',
        });

        expect(mockSend.mock.calls[0][0].input.MfaConfiguration).toBe('OFF');
        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toBe('');
      });
    });

    describe('undeclared downgrade to OFF on update (#1925)', () => {
      it('reads the live value and warns when the update turns MFA off', async () => {
        mockSend.mockResolvedValueOnce({ MfaConfiguration: 'ON' });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:downgrade' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { WebAuthnRelyingPartyID: 'auth.example.com' },
          {}
        );

        const getCall = mockSend.mock.calls[0][0];
        expect(getCall.constructor.name).toBe('GetUserPoolMfaConfigCommand');
        expect(getCall.input.UserPoolId).toBe('us-east-1_abc123');
        expect(mockSend.mock.calls[1][0].constructor.name).toBe('UpdateUserPoolCommand');

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('the template declares no MfaConfiguration');
        expect(warned).toContain('live value was ON');

        expect(mockSend.mock.calls[2][0].input.MfaConfiguration).toBe('OFF');
      });

      it('warns for a live OPTIONAL too', async () => {
        mockSend.mockResolvedValueOnce({ MfaConfiguration: 'OPTIONAL' });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:downgrade-opt' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { WebAuthnRelyingPartyID: 'auth.example.com' },
          {}
        );

        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
          'live value was OPTIONAL'
        );
      });

      it('does not probe or warn when the template declares MfaConfiguration', async () => {
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:pinned-off' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { WebAuthnRelyingPartyID: 'auth.example.com', MfaConfiguration: 'OFF' },
          {}
        );

        expect(
          mockSend.mock.calls.some((c) => c[0].constructor.name === 'GetUserPoolMfaConfigCommand')
        ).toBe(false);
        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
          'the template declares no MfaConfiguration'
        );
      });

      it('never probes on the create path', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:create-no-probe' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          WebAuthnRelyingPartyID: 'auth.example.com',
        });

        expect(mockSend).toHaveBeenCalledTimes(2);
        expect(
          mockSend.mock.calls.some((c) => c[0].constructor.name === 'GetUserPoolMfaConfigCommand')
        ).toBe(false);
      });

      it('does not warn when the update enables a factor, even though it probed', async () => {
        mockSend.mockResolvedValueOnce({ MfaConfiguration: 'ON' });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:no-downgrade' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { EnabledMfas: ['SOFTWARE_TOKEN_MFA'] },
          {}
        );

        expect(mockSend.mock.calls[2][0].input.MfaConfiguration).toBe('OPTIONAL');
        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
          'the template declares no MfaConfiguration'
        );
      });

      it('names the REFUSAL, not a missing declaration, when a declared value was rejected', async () => {
        mockSend.mockResolvedValueOnce({ MfaConfiguration: 'ON' });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:refused-announce' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { MfaConfiguration: null, WebAuthnRelyingPartyID: 'auth.example.com' },
          {},
          { replayingState: true }
        );

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('live value was ON');
        expect(warned).toContain('the declared MfaConfiguration was refused as malformed');
        expect(warned).not.toContain('the template declares no MfaConfiguration');
        expect(warned).toContain('Repair MfaConfiguration');
      });

      it('announces only AFTER SetUserPoolMfaConfig has landed', async () => {
        let warnCountWhenSetRan = -1;
        mockSend.mockResolvedValueOnce({ MfaConfiguration: 'ON' });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockImplementationOnce(() => {
          warnCountWhenSetRan = childLogger.warn.mock.calls.length;
          return Promise.resolve({});
        });
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:order' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { WebAuthnRelyingPartyID: 'auth.example.com' },
          {}
        );

        const announcedAt = childLogger.warn.mock.calls.findIndex((c) =>
          String(c[0]).includes('sent MfaConfiguration=OFF')
        );
        expect(announcedAt).toBeGreaterThanOrEqual(0);
        expect(warnCountWhenSetRan).toBeGreaterThanOrEqual(0);
        expect(announcedAt).toBeGreaterThanOrEqual(warnCountWhenSetRan);
      });

      it('announces nothing when SetUserPoolMfaConfig fails', async () => {
        mockSend.mockResolvedValueOnce({ MfaConfiguration: 'ON' });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockRejectedValueOnce(new Error('InvalidParameterException'));

        await expect(
          provider.update(
            'MyUserPool',
            'us-east-1_abc123',
            'AWS::Cognito::UserPool',
            { WebAuthnRelyingPartyID: 'auth.example.com' },
            {}
          )
        ).rejects.toThrow();

        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
          'sent MfaConfiguration=OFF'
        );
      });

      it('names a BLANK declaration as blank, not as a refusal', async () => {
        mockSend.mockResolvedValueOnce({ MfaConfiguration: 'OPTIONAL' });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:blank-announce' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { MfaConfiguration: '', WebAuthnRelyingPartyID: 'auth.example.com' },
          {}
        );

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('the declared MfaConfiguration is blank');
        expect(warned).not.toContain('was refused as malformed');
        expect(warned).toContain('Repair MfaConfiguration');
        expect(warned).toContain('live value was OPTIONAL');
      });

      it('names the missing declaration when the template really declared none', async () => {
        mockSend.mockResolvedValueOnce({ MfaConfiguration: 'ON' });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:absent-announce' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { WebAuthnRelyingPartyID: 'auth.example.com' },
          {}
        );

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('the template declares no MfaConfiguration');
        expect(warned).not.toContain('was refused as malformed');
        expect(warned).toContain('Declare MfaConfiguration: ON');
      });

      it('is best-effort: a failed probe does not fail the update', async () => {
        mockSend.mockRejectedValueOnce(new Error('AccessDenied'));
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:probe-fail' } });

        const result = await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { WebAuthnRelyingPartyID: 'auth.example.com' },
          {}
        );

        expect(result.physicalId).toBe('us-east-1_abc123');
        expect(mockSend.mock.calls[2][0].constructor.name).toBe('SetUserPoolMfaConfigCommand');
        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).not.toContain('live value was');
        expect(warned).not.toContain('undefined');
      });

      it('stays silent about the failed probe when the request does not resolve to OFF', async () => {
        const denied = new Error('not authorized to perform: cognito-idp:GetUserPoolMfaConfig');
        denied.name = 'AccessDeniedException';
        mockSend.mockRejectedValueOnce(denied);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:probe-denied-optional' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { EnabledMfas: ['SOFTWARE_TOKEN_MFA'] },
          {}
        );

        expect(mockSend.mock.calls[2][0].input.MfaConfiguration).toBe('OPTIONAL');
        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toBe('');
      });

      it('reports the OFF when a declared value was refused and the live value is unreadable', async () => {
        const denied = new Error('not authorized to perform: cognito-idp:GetUserPoolMfaConfig');
        denied.name = 'AccessDeniedException';
        mockSend.mockRejectedValueOnce(denied);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:quiet-path' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { MfaConfiguration: [], WebAuthnRelyingPartyID: 'auth.example.com' },
          {},
          { desiredFromAwsReadback: true }
        );

        expect(mockSend.mock.calls[2][0].input.MfaConfiguration).toBe('OFF');
        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('the declared MfaConfiguration could not be used');
        expect(warned).toContain('sent MfaConfiguration=OFF');
        expect(warned).toContain('could not be read');
        expect(warned).toContain('cognito-idp:GetUserPoolMfaConfig');
        expect(warned).not.toContain('live value was');
      });

      it('still reports the OFF when the unreadable live value failed with a name that cannot be converted', async () => {
        const denied = new Error('not authorized to perform: cognito-idp:GetUserPoolMfaConfig');
        void denied.stack; // Read `stack` before poisoning `name`: V8 formats the stack lazily from `name`.
        Object.defineProperty(denied, 'name', { value: Object.create(null) });
        mockSend.mockRejectedValueOnce(denied);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:quiet-path' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { MfaConfiguration: [], WebAuthnRelyingPartyID: 'auth.example.com' },
          {},
          { desiredFromAwsReadback: true }
        );

        expect(mockSend.mock.calls[2][0].input.MfaConfiguration).toBe('OFF');
        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('could not be read');
      });

      it('reports the OFF for an absent declaration with an unreadable live value', async () => {
        mockSend.mockRejectedValueOnce(new Error('boom'));
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:quiet-absent' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { WebAuthnRelyingPartyID: 'auth.example.com' },
          {}
        );

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('the template declares no MfaConfiguration');
        expect(warned).toContain('could not be read');
        expect(warned).not.toContain('could not be used');
      });

      it('never puts AWS raw error text in the warning, only in debug', async () => {
        const denied = new Error(
          'User: arn:aws:sts::123456789012:assumed-role/deploy/sess is not authorized to perform: cognito-idp:GetUserPoolMfaConfig'
        );
        denied.name = 'AccessDeniedException';
        mockSend.mockRejectedValueOnce(denied);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:probe-denied' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { WebAuthnRelyingPartyID: 'auth.example.com' },
          {}
        );

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).not.toContain('assumed-role');
        expect(warned).not.toContain('123456789012');
        const debugged = childLogger.debug.mock.calls.map((c) => String(c[0])).join('\n');
        expect(debugged).toContain('assumed-role');
        expect(debugged).toContain('AccessDeniedException');
      });
    });

    describe('empty-string EnabledMfas (#1932)', () => {
      it('warns when another MFA-routed property is present', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:blank-warn' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: '',
          WebAuthnRelyingPartyID: 'auth.example.com',
        });

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('EnabledMfas is an empty string');
        expect(warned).toContain('MfaConfiguration is OFF');
      });

      it('changes nothing about the request', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:blank-wire' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: '',
          WebAuthnRelyingPartyID: 'auth.example.com',
        });

        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.input.MfaConfiguration).toBe('OFF');
        expect(mfaCall.input.SoftwareTokenMfaConfiguration).toBeUndefined();
        expect(mfaCall.input.SmsMfaConfiguration).toBeUndefined();
        expect(mfaCall.input.EmailMfaConfiguration).toBeUndefined();
      });

      it('issues no SetUserPoolMfaConfig, and no warning, for a blank EnabledMfas on its own', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:blank-only' },
        });

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: '',
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toBe('');
      });

      it.each([
        ['null', null],
        ['an empty array', []],
      ])('stays silent for %s', async (_label, value) => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:blank-negative' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: value,
          WebAuthnRelyingPartyID: 'auth.example.com',
        });

        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
          'EnabledMfas is an empty string'
        );
      });
    });

    describe('a declared factor pinned to MfaConfiguration OFF (#1932 / #1977)', () => {
      it('refuses on the create path before any AWS call', async () => {
        await expect(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            MfaConfiguration: 'OFF',
          })
        ).rejects.toThrow(ProvisioningError);

        expect(mockSend).not.toHaveBeenCalled();
      });

      it('names MfaConfiguration, the factor block and the remedy', async () => {
        const error = await rejectionOf(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            MfaConfiguration: 'OFF',
          })
        );

        expect(error.message).toContain('MfaConfiguration is OFF');
        expect(error.message).toContain('SoftwareTokenMfaConfiguration');
        expect(error.message).toContain('EnabledMfas');
        expect(error.message).toContain(
          "Invalid MFA configuration given, can't turn off MFA and configure an MFA together"
        );
        expect(error.message).toContain('Set MfaConfiguration to ON or OPTIONAL');
        expect(error.message).toContain('If MFA is genuinely not wanted');
        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
          'MfaConfiguration is pinned to OFF'
        );
        expect(error.message).not.toContain('Failed to create Cognito User Pool');
      });

      it('names SmsMfaConfiguration when the OFF-pinned factor is SMS_MFA', async () => {
        const error = await rejectionOf(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            EnabledMfas: ['SMS_MFA'],
            SmsConfiguration: { SnsCallerArn: 'arn:aws:iam::123456789012:role/sms' },
            MfaConfiguration: 'OFF',
          })
        );

        expect(error.message).toContain('SmsMfaConfiguration');
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('stays silent for a MIS-SHAPED EnabledMfas pinned to OFF, leaving the dropped-entry warn to speak', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:malformed-off' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: 'SOFTWARE_TOKEN_MFA',
          MfaConfiguration: 'OFF',
        });

        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).not.toContain('MfaConfiguration is pinned to OFF');
        expect(warned).toContain('(not a list)');
        expect(warned).toContain('deploys with MFA DISABLED');
      });

      it('creates OFF beside an email-OTP message with no EnabledMfas', async () => {
        mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:off-msg' } });

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EmailAuthenticationMessage: 'Your code is {####}',
          MfaConfiguration: 'OFF',
        });

        const names = mockSend.mock.calls.map((c) => c[0].constructor.name);
        expect(names[0]).toBe('CreateUserPoolCommand');
        expect(mockSend.mock.calls[0][0].input.MfaConfiguration).toBe('OFF');
        expect(names).not.toContain('SetUserPoolMfaConfigCommand');
      });

      it('refuses on the update path before UpdateUserPool is sent', async () => {
        const error = await rejectionOf(
          provider.update(
            'MyUserPool',
            'us-east-1_abc123',
            'AWS::Cognito::UserPool',
            { EnabledMfas: ['SOFTWARE_TOKEN_MFA'], MfaConfiguration: 'OFF' },
            {}
          )
        );

        expect(error).toBeInstanceOf(ProvisioningError);
        expect(error.message).toContain('MfaConfiguration is OFF');
        expect(error.message).not.toContain('Failed to update Cognito User Pool');
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('still deploys, silently, when MfaConfiguration is not OFF', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:not-pinned' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
        });

        expect(mockSend.mock.calls[1][0].constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mockSend.mock.calls[1][0].input.MfaConfiguration).toBe('OPTIONAL');
        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toBe('');
      });

      it('still deploys a passkey-only pool, where OFF is correct', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:passkey-only' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          WebAuthnRelyingPartyID: 'auth.example.com',
          MfaConfiguration: 'OFF',
        });

        expect(mockSend.mock.calls[1][0].input).toEqual({
          UserPoolId: 'us-east-1_abc123',
          MfaConfiguration: 'OFF',
          WebAuthnConfiguration: { RelyingPartyId: 'auth.example.com' },
        });
        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toBe('');
      });
    });

    describe('EMAIL_OTP sign-in factor beside MfaConfiguration ON (#1975)', () => {
      const emailOtpPolicies = {
        SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] },
      };

      it('refuses an EMAIL_OTP sign-in factor on the create path before any AWS call', async () => {
        await expect(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            Policies: emailOtpPolicies,
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            MfaConfiguration: 'ON',
          })
        ).rejects.toThrow(ProvisioningError);

        expect(mockSend).not.toHaveBeenCalled();
      });

      it('refuses an EMAIL_OTP sign-in factor on the update path before UpdateUserPool is sent', async () => {
        const error = await rejectionOf(
          provider.update(
            'MyUserPool',
            'us-east-1_abc123',
            'AWS::Cognito::UserPool',
            {
              Policies: emailOtpPolicies,
              EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
              MfaConfiguration: 'ON',
            },
            { Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD'] } } }
          )
        );

        expect(error).toBeInstanceOf(ProvisioningError);
        expect(error.message).toContain('AllowedFirstAuthFactors allows EMAIL_OTP');
        expect(error.message).not.toContain('Failed to update Cognito User Pool');
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('names MfaConfiguration, AllowedFirstAuthFactors and the remedy', async () => {
        const error = await rejectionOf(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            Policies: emailOtpPolicies,
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            MfaConfiguration: 'ON',
          })
        );

        expect(error.message).toContain('MfaConfiguration is ON');
        expect(error.message).toContain(
          'Policies.SignInPolicy.AllowedFirstAuthFactors allows EMAIL_OTP'
        );
        expect(error.message).toContain(
          'Only PASSWORD and WEB_AUTHN (if configured) can be enabled as an auth factor if MFA is enabled'
        );
        expect(error.message).toContain(
          'Remove EMAIL_OTP from Policies.SignInPolicy.AllowedFirstAuthFactors, leaving PASSWORD'
        );
        expect(error.message).toContain(
          '(Setting MfaConfiguration to OPTIONAL or OFF also clears the conflict, but weakens MFA.)'
        );
        // Slice from the remedy: the quoted AWS text names WEB_AUTHN, but switching to it alone is
        // also rejected under ON.
        const remedy = error.message.slice(error.message.indexOf('Remove EMAIL_OTP'));
        expect(remedy).not.toContain('WEB_AUTHN');
        expect(error.message).not.toContain('Failed to create Cognito User Pool');
      });

      it('refuses SMS_OTP the same way', async () => {
        const error = await rejectionOf(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'SMS_OTP'] } },
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            MfaConfiguration: 'ON',
          })
        );

        expect(error.message).toContain('allows SMS_OTP');
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('names BOTH offending factors when a policy carries both', async () => {
        const error = await rejectionOf(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            Policies: {
              SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP', 'SMS_OTP'] },
            },
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            MfaConfiguration: 'ON',
          })
        );

        expect(error.message).toContain('allows EMAIL_OTP, SMS_OTP');
        expect(error.message).toContain('Remove EMAIL_OTP, SMS_OTP from');
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('still deploys EMAIL_OTP + ON when no SetUserPoolMfaConfig is sent', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:no-mfa-call' },
        });

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          Policies: emailOtpPolicies,
          MfaConfiguration: 'ON',
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(mockSend.mock.calls[0][0].constructor.name).toBe('CreateUserPoolCommand');
        expect(mockSend.mock.calls[0][0].input.MfaConfiguration).toBe('ON');
      });

      it('still updates EMAIL_OTP + ON when no SetUserPoolMfaConfig is sent', async () => {
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:no-mfa-call-upd' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { Policies: emailOtpPolicies, MfaConfiguration: 'ON' },
          {}
        );

        expect(mockSend).toHaveBeenCalledTimes(2);
        expect(mockSend.mock.calls[0][0].constructor.name).toBe('UpdateUserPoolCommand');
        expect(mockSend.mock.calls[0][0].input.MfaConfiguration).toBe('ON');
      });

      it('still deploys PASSWORD + WEB_AUTHN under MfaConfiguration ON with MULTI factor', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:allowed-factors' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'] } },
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
          MfaConfiguration: 'ON',
          WebAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
        });

        expect(mockSend.mock.calls[0][0].input.Policies).toEqual({
          SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'] },
        });
        expect(mockSend.mock.calls[1][0].input.MfaConfiguration).toBe('ON');
        expect(mockSend.mock.calls[1][0].input.WebAuthnConfiguration).toEqual({
          FactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
        });
      });

      // WebAuthnRelyingPartyID builds an MFA request with no factor block; without a request the
      // sign-in rule is never reached.
      it('still deploys EMAIL_OTP when MfaConfiguration is OFF', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:email-otp-off' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          Policies: emailOtpPolicies,
          WebAuthnRelyingPartyID: 'auth.example.com',
          MfaConfiguration: 'OFF',
        });

        expect(mockSend).toHaveBeenCalledTimes(2);
        expect(mockSend.mock.calls[1][0].constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mockSend.mock.calls[1][0].input.MfaConfiguration).toBe('OFF');
      });

      it('still deploys EMAIL_OTP under OPTIONAL, which AWS ACCEPTS', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:email-otp-optional' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          Policies: emailOtpPolicies,
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
          MfaConfiguration: 'OPTIONAL',
        });

        expect(mockSend.mock.calls[1][0].input.MfaConfiguration).toBe('OPTIONAL');
      });

      // EnabledMfas is required: without an MFA request the factor deny-list is never consulted.
      it('still deploys a factor cdkd does not know, rather than assuming the allow-list', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:future-factor' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          Policies: {
            SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'FUTURE_AWS_FACTOR'] },
          },
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
          MfaConfiguration: 'ON',
        });

        expect(mockSend).toHaveBeenCalledTimes(2);
        expect(mockSend.mock.calls[0][0].constructor.name).toBe('CreateUserPoolCommand');
        expect(mockSend.mock.calls[1][0].constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mockSend.mock.calls[1][0].input.MfaConfiguration).toBe('ON');
      });

      it.each([
        ['a scalar Policies', { Policies: 'PASSWORD,EMAIL_OTP' }],
        ['a scalar SignInPolicy', { Policies: { SignInPolicy: 'EMAIL_OTP' } }],
        [
          'a scalar AllowedFirstAuthFactors',
          { Policies: { SignInPolicy: { AllowedFirstAuthFactors: 'EMAIL_OTP' } } },
        ],
        [
          'an intrinsic-valued member',
          { Policies: { SignInPolicy: { AllowedFirstAuthFactors: [{ Ref: 'Factor' }] } } },
        ],
        ['a null Policies', { Policies: null }],
        ['a null SignInPolicy', { Policies: { SignInPolicy: null } }],
        // Nested list: `String(['EMAIL_OTP'])` is `'EMAIL_OTP'`, so this catches a missing string
        // filter.
        [
          'a nested-list member',
          { Policies: { SignInPolicy: { AllowedFirstAuthFactors: [['EMAIL_OTP']] } } },
        ],
      ])('still deploys with %s', async (_label, extra) => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:malformed-signin' },
        });
        mockSend.mockResolvedValueOnce({});

        // EnabledMfas is required: without an MFA request these bags never reach the SignInPolicy
        // shape guards.
        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          ...(extra as Record<string, unknown>),
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
          MfaConfiguration: 'ON',
        });

        expect(mockSend).toHaveBeenCalledTimes(2);
        expect(mockSend.mock.calls[0][0].constructor.name).toBe('CreateUserPoolCommand');
        expect(mockSend.mock.calls[1][0].constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mockSend.mock.calls[1][0].input.MfaConfiguration).toBe('ON');
      });
    });

    describe('WEB_AUTHN sign-in factor beside MfaConfiguration ON (#2064)', () => {
      const webAuthnPolicies = {
        SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'] },
      };

      it('refuses WEB_AUTHN + ON without WebAuthnFactorConfiguration on create, before any call', async () => {
        const error = await rejectionOf(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            Policies: webAuthnPolicies,
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            MfaConfiguration: 'ON',
          })
        );

        expect(error).toBeInstanceOf(ProvisioningError);
        expect(error.message).toContain(
          'MfaConfiguration is ON while Policies.SignInPolicy.AllowedFirstAuthFactors allows WEB_AUTHN'
        );
        expect(error.message).toContain(
          'WebAuthnFactorConfiguration is not MULTI_FACTOR_WITH_USER_VERIFICATION'
        );
        expect(error.message).toContain(
          'Cannot set WebAuthn factor configuration to SINGLE_FACTOR if MFA is required'
        );
        expect(error.message).toContain(
          'Set WebAuthnFactorConfiguration to MULTI_FACTOR_WITH_USER_VERIFICATION'
        );
        expect(error.message).toContain(
          'or remove WEB_AUTHN from Policies.SignInPolicy.AllowedFirstAuthFactors'
        );
        expect(error.message).not.toContain('Failed to create Cognito User Pool');
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('refuses an explicit SINGLE_FACTOR the same way', async () => {
        const error = await rejectionOf(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            Policies: webAuthnPolicies,
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            MfaConfiguration: 'ON',
            WebAuthnFactorConfiguration: 'SINGLE_FACTOR',
          })
        );

        expect(error.message).toContain('allows WEB_AUTHN');
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('refuses on the update path before UpdateUserPool is sent', async () => {
        const error = await rejectionOf(
          provider.update(
            'MyUserPool',
            'us-east-1_abc123',
            'AWS::Cognito::UserPool',
            { Policies: webAuthnPolicies, EnabledMfas: ['SOFTWARE_TOKEN_MFA'], MfaConfiguration: 'ON' },
            { Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD'] } } }
          )
        );

        expect(error).toBeInstanceOf(ProvisioningError);
        expect(error.message).toContain('allows WEB_AUTHN');
        expect(mockSend).not.toHaveBeenCalled();
      });

      it('sends FactorConfiguration and deploys WEB_AUTHN + ON with MULTI on update', async () => {
        mockSend.mockResolvedValueOnce({ MfaConfiguration: 'OPTIONAL' });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:multi' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          {
            Policies: webAuthnPolicies,
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            MfaConfiguration: 'ON',
            WebAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
          },
          {}
        );

        expect(mockSend).toHaveBeenCalledTimes(4);
        expect(mockSend.mock.calls[0][0].constructor.name).toBe('GetUserPoolMfaConfigCommand');
        expect(mockSend.mock.calls[1][0].constructor.name).toBe('UpdateUserPoolCommand');
        const mfaCall = mockSend.mock.calls[2][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.MfaConfiguration).toBe('ON');
        expect(mfaCall.input.WebAuthnConfiguration).toEqual({
          FactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
        });
      });

      it('does not refuse WEB_AUTHN under OPTIONAL', async () => {
        mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:opt' } });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          Policies: webAuthnPolicies,
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
          MfaConfiguration: 'OPTIONAL',
        });

        expect(mockSend.mock.calls[1][0].input.MfaConfiguration).toBe('OPTIONAL');
      });

      it('routes a lone WebAuthnFactorConfiguration through SetUserPoolMfaConfig under OFF', async () => {
        mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:lone' } });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          WebAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
        });

        expect(mockSend).toHaveBeenCalledTimes(2);
        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.MfaConfiguration).toBe('OFF');
        expect(mfaCall.input.WebAuthnConfiguration).toEqual({
          FactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
        });
      });
    });

    describe('SetUserPoolMfaConfig before UpdateUserPool (#3562)', () => {
      const addWebAuthnMulti = {
        Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'] } },
        EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
        MfaConfiguration: 'ON',
        WebAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
      };
      const liveOnSingle = {
        MfaConfiguration: 'ON',
        SoftwareTokenMfaConfiguration: { Enabled: true },
      };
      const names = () => mockSend.mock.calls.map((c) => c[0].constructor.name);

      it('sends the MFA configuration first when the pool is live at ON without MULTI', async () => {
        mockSend.mockResolvedValueOnce(liveOnSingle);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:mfa-first' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          addWebAuthnMulti,
          {}
        );

        expect(names()).toEqual([
          'GetUserPoolMfaConfigCommand',
          'SetUserPoolMfaConfigCommand',
          'UpdateUserPoolCommand',
          'DescribeUserPoolCommand',
        ]);
        expect(mockSend.mock.calls[1][0].input).toMatchObject({
          MfaConfiguration: 'ON',
          WebAuthnConfiguration: { FactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION' },
        });
        expect(mockSend.mock.calls[2][0].input.Policies).toEqual(addWebAuthnMulti.Policies);
      });

      it.each([
        ['live OPTIONAL', { MfaConfiguration: 'OPTIONAL' }],
        ['live OFF', { MfaConfiguration: 'OFF' }],
        [
          'live ON already at MULTI',
          {
            MfaConfiguration: 'ON',
            WebAuthnConfiguration: { FactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION' },
          },
        ],
      ])('keeps UpdateUserPool first for %s', async (_label, live) => {
        mockSend.mockResolvedValueOnce(live);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:usual' } });

        await provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', addWebAuthnMulti, {});

        expect(names()).toEqual([
          'GetUserPoolMfaConfigCommand',
          'UpdateUserPoolCommand',
          'SetUserPoolMfaConfigCommand',
          'DescribeUserPoolCommand',
        ]);
      });

      it('keeps the usual order when the order read fails with a name that cannot be converted', async () => {
        const denied = new Error('not authorized');
        void denied.stack; // Read `stack` before poisoning `name`: V8 formats the stack lazily from `name`.
        Object.defineProperty(denied, 'name', { value: Object.create(null) });
        mockSend.mockRejectedValueOnce(denied);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:read-failed' } });

        await provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', addWebAuthnMulti, {});

        expect(names().slice(1, 3)).toEqual(['UpdateUserPoolCommand', 'SetUserPoolMfaConfigCommand']);
        const debugged = childLogger.debug.mock.calls.map((c) => String(c[0])).join('\n');
        expect(debugged).toContain('while choosing the call order (a value that could not be converted to text)');
      });

      it('keeps the usual order when the order read fails, saying so at debug only', async () => {
        mockSend.mockRejectedValueOnce(
          Object.assign(new Error('User: arn:aws:sts::123456789012:assumed-role/r/s is not authorized'), {
            name: 'AccessDeniedException',
          })
        );
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:read-failed' } });

        await provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', addWebAuthnMulti, {});

        expect(names().slice(1, 3)).toEqual(['UpdateUserPoolCommand', 'SetUserPoolMfaConfigCommand']);
        const debugged = childLogger.debug.mock.calls.map((c) => String(c[0])).join('\n');
        expect(debugged).toContain(
          'GetUserPoolMfaConfig failed for UserPool us-east-1_abc123 while choosing the call order (AccessDeniedException)'
        );
        for (const level of [childLogger.warn, childLogger.info, childLogger.error]) {
          expect(level.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('123456789012');
        }
      });

      it('restores the previous MFA configuration when UpdateUserPool then fails', async () => {
        const prior = {
          MfaConfiguration: 'ON',
          SmsMfaConfiguration: { SmsConfiguration: { SnsCallerArn: 'arn:aws:iam::0:role/sms' } },
          SoftwareTokenMfaConfiguration: { Enabled: true },
          EmailMfaConfiguration: { Message: 'code {####}' },
          WebAuthnConfiguration: { RelyingPartyId: 'auth.example.com', FactorConfiguration: 'SINGLE_FACTOR' },
        };
        mockSend.mockResolvedValueOnce(prior);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockRejectedValueOnce(
          Object.assign(new Error('bad EmailVerificationSubject'), { name: 'InvalidParameterException' })
        );
        mockSend.mockResolvedValueOnce({});

        const error = await rejectionOf(
          provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', addWebAuthnMulti, {})
        );

        expect(error.message).toContain('bad EmailVerificationSubject');
        expect(names()).toEqual([
          'GetUserPoolMfaConfigCommand',
          'SetUserPoolMfaConfigCommand',
          'UpdateUserPoolCommand',
          'SetUserPoolMfaConfigCommand',
        ]);
        expect(mockSend.mock.calls[3][0].input).toEqual({ UserPoolId: 'us-east-1_abc123', ...prior });
        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
          'restoring the previous one also failed'
        );
      });

      it('announces a failed restore by error class and still surfaces the original error', async () => {
        mockSend.mockResolvedValueOnce(liveOnSingle);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockRejectedValueOnce(
          Object.assign(new Error('bad EmailVerificationSubject'), { name: 'InvalidParameterException' })
        );
        mockSend.mockRejectedValueOnce(
          Object.assign(new Error('User: arn:aws:sts::123456789012:assumed-role/r/s denied'), {
            name: 'AccessDeniedException',
          })
        );

        const error = await rejectionOf(
          provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', addWebAuthnMulti, {})
        );

        expect(error.message).toContain('bad EmailVerificationSubject');
        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('restoring the previous one also failed (AccessDeniedException)');
        expect(warned).toContain('may now carry the NEW MFA configuration with its OLD sign-in policy');
        expect(warned).not.toContain('123456789012');
      });

      it('still warns, and surfaces the original error, when the restore failure name cannot be converted', async () => {
        mockSend.mockResolvedValueOnce(liveOnSingle);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockRejectedValueOnce(
          Object.assign(new Error('bad EmailVerificationSubject'), { name: 'InvalidParameterException' })
        );
        const restoreError = new Error('restore refused');
        Object.defineProperty(restoreError, 'name', { value: Object.create(null) });
        mockSend.mockRejectedValueOnce(restoreError);

        const error = await rejectionOf(
          provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', addWebAuthnMulti, {})
        );

        expect(error.message).toContain('bad EmailVerificationSubject');
        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain(
          'restoring the previous one also failed (a value that could not be converted to text)'
        );
      });

      it.each([
        ['bare', 'a clean', 'us-east-1_abc123'],
        ['withheld', 'a shell-active', `us-east-1_abc${FORGED_QUOTE}`],
        ['withheld', 'a control-byte', `us-east-1_abc${FORGED_CTRL}`],
      ])('the failed-restore check command is %s for %s pool id', async (outcome, _label, poolId) => {
        mockSend.mockResolvedValueOnce(liveOnSingle);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockRejectedValueOnce(
          Object.assign(new Error('bad EmailVerificationSubject'), { name: 'InvalidParameterException' })
        );
        mockSend.mockRejectedValueOnce(
          Object.assign(new Error('denied'), { name: 'AccessDeniedException' })
        );

        await rejectionOf(
          provider.update('MyUserPool', poolId, 'AWS::Cognito::UserPool', addWebAuthnMulti, {})
        );

        const warned = childLogger.warn.mock.calls
          .map((c) => String(c[0]))
          .find((m) => m.includes('restoring the previous one also failed'))!;
        if (outcome === 'bare') {
          expect(warned).toContain(
            `aws cognito-idp get-user-pool-mfa-config --user-pool-id ${poolId} --region us-east-1`
          );
        } else {
          expectWithheld(warned, 'aws cognito-idp');
        }
      });

      it('does not reorder the lower-MFA-and-add-EMAIL_OTP edit CloudFormation also rejects', async () => {
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:parity' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          {
            Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] } },
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            MfaConfiguration: 'OPTIONAL',
          },
          {}
        );

        expect(names()).toEqual([
          'UpdateUserPoolCommand',
          'SetUserPoolMfaConfigCommand',
          'DescribeUserPoolCommand',
        ]);
      });

      it('does not reorder an edit that lowers MFA to OPTIONAL while adding WEB_AUTHN', async () => {
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:lowering' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { ...addWebAuthnMulti, MfaConfiguration: 'OPTIONAL' },
          {}
        );

        expect(names()).toEqual([
          'UpdateUserPoolCommand',
          'SetUserPoolMfaConfigCommand',
          'DescribeUserPoolCommand',
        ]);
      });

      it('does not read the order state when the template sends no WEB_AUTHN list', async () => {
        mockSend.mockResolvedValueOnce({ UserPool: {} });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:no-list' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          {
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
            MfaConfiguration: 'ON',
            WebAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
          },
          {}
        );

        expect(names()).not.toContain('GetUserPoolMfaConfigCommand');
      });

      it('does not read the order state when the sent list has no WEB_AUTHN', async () => {
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:no-webauthn' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          {
            ...addWebAuthnMulti,
            Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD'] } },
          },
          {}
        );

        expect(names()).toEqual([
          'UpdateUserPoolCommand',
          'SetUserPoolMfaConfigCommand',
          'DescribeUserPoolCommand',
        ]);
      });
    });

    describe('live sign-in policy under MfaConfiguration ON (#2051)', () => {
      const onWithFactor = { EnabledMfas: ['SOFTWARE_TOKEN_MFA'], MfaConfiguration: 'ON' };
      const livePool = (factors?: string[]) => ({
        UserPool: factors ? { Policies: { SignInPolicy: { AllowedFirstAuthFactors: factors } } } : {},
      });

      it('refuses when the LIVE list allows EMAIL_OTP and the template dropped SignInPolicy', async () => {
        mockSend.mockResolvedValueOnce(livePool(['PASSWORD', 'EMAIL_OTP']));

        const error = await rejectionOf(
          provider.update(
            'MyUserPool',
            'us-east-1_abc123',
            'AWS::Cognito::UserPool',
            { ...onWithFactor, AutoVerifiedAttributes: ['email'] },
            {
              Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] } },
              EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
              MfaConfiguration: 'OPTIONAL',
            }
          )
        );

        expect(error).toBeInstanceOf(ProvisioningError);
        expect(error.message).toContain(
          "MfaConfiguration is ON while the pool's LIVE Policies.SignInPolicy.AllowedFirstAuthFactors allows EMAIL_OTP"
        );
        expect(error.message).toContain('UpdateUserPool PRESERVES an omitted sub-key');
        expect(error.message).toContain('removing the block cannot remove a factor');
        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(mockSend.mock.calls[0][0].constructor.name).toBe('DescribeUserPoolCommand');
        expect(mockSend.mock.calls[0][0].input.UserPoolId).toBe('us-east-1_abc123');
      });

      it('refuses a live EMAIL_OTP the previous record never declared', async () => {
        mockSend.mockResolvedValueOnce(livePool(['PASSWORD', 'EMAIL_OTP']));

        const error = await rejectionOf(
          provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', onWithFactor, {})
        );

        expect(error.message).toContain('LIVE Policies.SignInPolicy.AllowedFirstAuthFactors allows EMAIL_OTP');
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      it('refuses a live WEB_AUTHN when the request does not carry MULTI (rule 3, live arm)', async () => {
        mockSend.mockResolvedValueOnce(livePool(['PASSWORD', 'WEB_AUTHN']));

        const error = await rejectionOf(
          provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', onWithFactor, {})
        );

        expect(error.message).toContain('LIVE Policies.SignInPolicy.AllowedFirstAuthFactors allows WEB_AUTHN');
        expect(error.message).toContain(
          'or declare Policies.SignInPolicy with AllowedFirstAuthFactors that leave out WEB_AUTHN'
        );
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      it('passes a live WEB_AUTHN when the request carries MULTI', async () => {
        mockSend.mockResolvedValueOnce(livePool(['PASSWORD', 'WEB_AUTHN']));
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:live-multi' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { ...onWithFactor, WebAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION' },
          {}
        );

        expect(mockSend).toHaveBeenCalledTimes(4);
        expect(mockSend.mock.calls[2][0].input.WebAuthnConfiguration).toEqual({
          FactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
        });
      });

      it.each([
        ['[PASSWORD]', livePool(['PASSWORD'])],
        ['no sign-in policy at all', livePool()],
        ['a factor cdkd does not know', livePool(['PASSWORD', 'FUTURE_AWS_FACTOR'])],
      ])('passes a live list of %s', async (_label, live) => {
        mockSend.mockResolvedValueOnce(live);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:live-ok' } });

        await provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', onWithFactor, {});

        expect(mockSend.mock.calls.map((c) => c[0].constructor.name)).toEqual([
          'DescribeUserPoolCommand',
          'UpdateUserPoolCommand',
          'SetUserPoolMfaConfigCommand',
          'DescribeUserPoolCommand',
        ]);
      });

      it('proceeds when the live read fails with a name that cannot be converted', async () => {
        const denied = new Error('not authorized');
        void denied.stack; // Read `stack` before poisoning `name`: V8 formats the stack lazily from `name`.
        Object.defineProperty(denied, 'name', { value: Object.create(null) });
        mockSend.mockRejectedValueOnce(denied);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:read-failed' } });

        await provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', onWithFactor, {});

        expect(mockSend.mock.calls[1][0].constructor.name).toBe('UpdateUserPoolCommand');
        const debugged = childLogger.debug.mock.calls.map((c) => String(c[0])).join('\n');
        expect(debugged).toContain('before the MFA pre-flight (a value that could not be converted to text)');
      });

      it('proceeds when the live read fails, saying so at debug only', async () => {
        const denied = Object.assign(new Error('User: arn:aws:sts::123456789012:assumed-role/r/s is not authorized'), {
          name: 'AccessDeniedException',
        });
        mockSend.mockRejectedValueOnce(denied);
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:read-failed' } });

        await provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', onWithFactor, {});

        expect(mockSend).toHaveBeenCalledTimes(4);
        expect(mockSend.mock.calls[1][0].constructor.name).toBe('UpdateUserPoolCommand');
        const debugged = childLogger.debug.mock.calls.map((c) => String(c[0])).join('\n');
        expect(debugged).toContain('DescribeUserPool failed for UserPool us-east-1_abc123 before the MFA pre-flight (AccessDeniedException)');
        for (const level of [childLogger.warn, childLogger.info, childLogger.error]) {
          expect(level.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('123456789012');
        }
      });

      it('retries a transient live-read failure and still refuses', async () => {
        vi.useFakeTimers();
        try {
          const transient = Object.assign(new Error('please retry'), {
            name: 'ConcurrentModificationException',
          });
          mockSend.mockRejectedValueOnce(transient);
          mockSend.mockResolvedValueOnce(livePool(['PASSWORD', 'EMAIL_OTP']));

          const pending = rejectionOf(
            provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', onWithFactor, {})
          );
          await vi.runAllTimersAsync();
          const error = await pending;

          expect(error.message).toContain('LIVE Policies.SignInPolicy.AllowedFirstAuthFactors allows EMAIL_OTP');
          expect(mockSend).toHaveBeenCalledTimes(2);
          expect(mockSend.mock.calls.every((c) => c[0].constructor.name === 'DescribeUserPoolCommand')).toBe(
            true
          );
        } finally {
          vi.useRealTimers();
        }
      });

      it.each([
        ['a SignInPolicy with no AllowedFirstAuthFactors', { Policies: { SignInPolicy: {} } }],
        [
          'a PasswordPolicy-only Policies container',
          { Policies: { PasswordPolicy: { MinimumLength: 12 } } },
        ],
      ])('reads the live list for %s', async (_label, extra) => {
        mockSend.mockResolvedValueOnce(livePool(['PASSWORD', 'EMAIL_OTP']));

        const error = await rejectionOf(
          provider.update(
            'MyUserPool',
            'us-east-1_abc123',
            'AWS::Cognito::UserPool',
            { ...onWithFactor, ...(extra as Record<string, unknown>) },
            {}
          )
        );

        expect(error.message).toContain('LIVE Policies.SignInPolicy.AllowedFirstAuthFactors allows EMAIL_OTP');
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      it('refuses when the template drops a previously-declared MULTI', async () => {
        mockSend.mockResolvedValueOnce(livePool(['PASSWORD', 'WEB_AUTHN']));

        const error = await rejectionOf(
          provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', onWithFactor, {
            ...onWithFactor,
            WebAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
          })
        );

        expect(error.message).toContain('allows WEB_AUTHN');
        expect(error.message).toContain('WebAuthnFactorConfiguration is not MULTI_FACTOR_WITH_USER_VERIFICATION');
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

      it('does not read the live pool when the template sends SignInPolicy', async () => {
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:template-wins' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { ...onWithFactor, Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD'] } } },
          { Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] } } }
        );

        expect(mockSend.mock.calls[0][0].constructor.name).toBe('UpdateUserPoolCommand');
        expect(mockSend).toHaveBeenCalledTimes(3);
      });

      it.each([
        [
          'MfaConfiguration OPTIONAL',
          { EnabledMfas: ['SOFTWARE_TOKEN_MFA'], MfaConfiguration: 'OPTIONAL' },
          ['UpdateUserPoolCommand', 'SetUserPoolMfaConfigCommand', 'DescribeUserPoolCommand'],
        ],
        [
          'no MFA-routed property',
          { MfaConfiguration: 'ON' },
          ['UpdateUserPoolCommand', 'DescribeUserPoolCommand'],
        ],
      ])('does not read the live pool for %s', async (_label, props, expected) => {
        for (let i = 1; i < expected.length; i++) mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:no-read' } });

        await provider.update('MyUserPool', 'us-east-1_abc123', 'AWS::Cognito::UserPool', props, {});

        expect(mockSend.mock.calls.map((c) => c[0].constructor.name)).toEqual(expected);
      });

      it('never reads a live pool on create', async () => {
        mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:create' } });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', onWithFactor);

        expect(mockSend.mock.calls.map((c) => c[0].constructor.name)).toEqual([
          'CreateUserPoolCommand',
          'SetUserPoolMfaConfigCommand',
        ]);
      });
    });

    describe('email-OTP message without the EMAIL_OTP factor (#8646)', () => {
      const announced = () =>
        childLogger.warn.mock.calls
          .map((c) => String(c[0]))
          .filter((m) => m.includes('ignored because EnabledMfas does not list EMAIL_OTP'));
      const names = () => mockSend.mock.calls.map((c) => c[0].constructor.name);

      it('sends no SetUserPoolMfaConfig for a bare message, leaving MFA OFF, and warns', async () => {
        mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:msg' } });

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EmailAuthenticationMessage: 'code {####}',
          EmailAuthenticationSubject: 'Your code',
          Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] } },
        });

        expect(names()).not.toContain('SetUserPoolMfaConfigCommand');
        expect(mockSend.mock.calls[0][0].input).not.toHaveProperty('MfaConfiguration');
        const lines = announced();
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(
          'EmailAuthenticationMessage and EmailAuthenticationSubject are ignored'
        );
        expect(lines[0]).toContain('as CloudFormation ignores it');
      });

      it('keeps the message out of a request another factor builds', async () => {
        mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:msg-tok' } });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          MfaConfiguration: 'OPTIONAL',
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
          EmailAuthenticationSubject: 'Your code',
        });

        const mfa = mockSend.mock.calls[1][0];
        expect(mfa.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfa.input).not.toHaveProperty('EmailMfaConfiguration');
        expect(mfa.input.MfaConfiguration).toBe('OPTIONAL');
        expect(announced()).toHaveLength(1);
        expect(announced()[0]).toContain('EmailAuthenticationSubject is ignored');
      });

      it('says nothing when EnabledMfas lists EMAIL_OTP', async () => {
        mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:msg-ok' } });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: ['EMAIL_OTP'],
          EmailAuthenticationSubject: 'Your code',
        });

        expect(mockSend.mock.calls[1][0].input.EmailMfaConfiguration).toEqual({ Subject: 'Your code' });
        expect(announced()).toEqual([]);
      });

      it('defers to the malformed-EnabledMfas warning, sending no email block', async () => {
        mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:msg-bad' } });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          EnabledMfas: 'EMAIL_OTP',
          EmailAuthenticationMessage: 'code {####}',
        });

        expect(mockSend.mock.calls[1][0].input).not.toHaveProperty('EmailMfaConfiguration');
        expect(announced()).toEqual([]);
        const warned = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned).toContain('(not a list)');
      });
    });

    describe('blank-string MfaConfiguration (#1925)', () => {
      it('warns for a WebAuthn-only pool, which used to fail LOUDLY at AWS', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:blank-cfg-warn' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          MfaConfiguration: '',
          WebAuthnRelyingPartyID: 'auth.example.com',
        });

        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
          'MfaConfiguration is an empty string'
        );
      });

      it('warns when a blank value downgrades a declared factor to the OPTIONAL default', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:blank-cfg-factor' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          MfaConfiguration: '',
          EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
        });

        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
          'MfaConfiguration is an empty string'
        );
        expect(mockSend.mock.calls[1][0].input.MfaConfiguration).toBe('OPTIONAL');
      });

      it('warns on the update path too', async () => {
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:blank-cfg-upd' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { MfaConfiguration: '' },
          {}
        );

        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
          'MfaConfiguration is an empty string'
        );
      });

      it.each([
        ['an empty string', ''],
        ['a whitespace-only string', '   '],
        ['a tab', '\t'],
      ])('warns for %s AND sends the default, not the blank, to AWS', async (_label, value) => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:blank-cfg-wire' },
        });
        mockSend.mockResolvedValueOnce({});

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          MfaConfiguration: value,
          WebAuthnRelyingPartyID: 'auth.example.com',
        });

        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
          'MfaConfiguration is an empty string'
        );
        const mfaCall = mockSend.mock.calls[1][0];
        expect(mfaCall.constructor.name).toBe('SetUserPoolMfaConfigCommand');
        expect(mfaCall.input.MfaConfiguration).toBe('OFF');
      });

      it.each([
        ['an empty string', ''],
        ['a whitespace-only string', '   '],
      ])('keeps %s off CreateUserPool entirely', async (_label, value) => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:blank-cfg-create' },
        });

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          MfaConfiguration: value,
          UserPoolName: 'plain',
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(mockSend.mock.calls[0][0].input.MfaConfiguration).toBeUndefined();
      });

      it('keeps a whitespace-only value off UpdateUserPool too', async () => {
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:blank-cfg-upd-ws' } });

        await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { MfaConfiguration: '   ' },
          {}
        );

        expect(mockSend.mock.calls[0][0].constructor.name).toBe('UpdateUserPoolCommand');
        expect(mockSend.mock.calls[0][0].input.MfaConfiguration).toBeUndefined();
      });

      it('folds a whitespace-only value the same way on the diff side', () => {
        expect(
          provider.canonicalizeDesiredProperties('AWS::Cognito::UserPool', {
            MfaConfiguration: '   ',
            WebAuthnRelyingPartyID: 'auth.example.com',
          })['MfaConfiguration']
        ).toBe('OFF');
      });

      it.each([
        ['a well-formed value', { MfaConfiguration: 'OFF' } as Record<string, unknown>],
        ['an absent value', {} as Record<string, unknown>],
      ])('stays silent for %s', async (_label, extra) => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:blank-cfg-negative' },
        });

        await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          UserPoolName: 'plain',
          ...extra,
        });

        expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain(
          'MfaConfiguration is an empty string'
        );
      });
    });

    describe('effectiveProperties for a substituted MfaConfiguration (#1925)', () => {
      it('records the sent value on the replay-CREATE downgrade arm', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:eff-replay' },
        });
        mockSend.mockResolvedValueOnce({});

        const result = await provider.create(
          'MyUserPool',
          'AWS::Cognito::UserPool',
          { MfaConfiguration: null, EnabledMfas: ['SOFTWARE_TOKEN_MFA'] },
          { replayingState: true }
        );

        const sent = mockSend.mock.calls[1][0].input.MfaConfiguration;
        expect(sent).toBe('OPTIONAL');
        expect(result.effectiveProperties?.['MfaConfiguration']).toBe(sent);
        expect(result.effectiveProperties?.['EnabledMfas']).toEqual(['SOFTWARE_TOKEN_MFA']);
      });

      it('records the sent value on the update warn-and-default arm', async () => {
        mockSend.mockResolvedValueOnce({ MfaConfiguration: 'OFF' });
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({});
        mockSend.mockResolvedValueOnce({ UserPool: { Arn: 'arn:eff-upd' } });

        const result = await provider.update(
          'MyUserPool',
          'us-east-1_abc123',
          'AWS::Cognito::UserPool',
          { MfaConfiguration: null, EnabledMfas: ['SOFTWARE_TOKEN_MFA'] },
          {},
          { replayingState: true }
        );

        const sent = mockSend.mock.calls[2][0].input.MfaConfiguration;
        expect(sent).toBe('OPTIONAL');
        expect(result.effectiveProperties?.['MfaConfiguration']).toBe(sent);
      });

      it('records the sent value on the blank-string arm', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:eff-blank' },
        });
        mockSend.mockResolvedValueOnce({});

        const result = await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          MfaConfiguration: '',
          WebAuthnRelyingPartyID: 'auth.example.com',
        });

        const sent = mockSend.mock.calls[1][0].input.MfaConfiguration;
        expect(sent).toBe('OFF');
        expect(result.effectiveProperties?.['MfaConfiguration']).toBe(sent);
      });

      it('drops the key when a blank value means nothing is sent at all', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:eff-blank-nosend' },
        });

        const result = await provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
          MfaConfiguration: '',
          UserPoolName: 'plain',
        });

        expect(mockSend).toHaveBeenCalledTimes(1);
        expect(mockSend.mock.calls[0][0].input.MfaConfiguration).toBeUndefined();
        expect(result.effectiveProperties).toBeDefined();
        expect('MfaConfiguration' in result.effectiveProperties!).toBe(false);
        expect(result.effectiveProperties?.['UserPoolName']).toBe('plain');
      });

      it.each([
        ['a well-formed value', { MfaConfiguration: 'ON', EnabledMfas: ['SOFTWARE_TOKEN_MFA'] }],
        ['an absent value', { EnabledMfas: ['SOFTWARE_TOKEN_MFA'] }],
      ])('reports nothing for %s', async (_label, props) => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:eff-none' },
        });
        mockSend.mockResolvedValueOnce({});

        const result = await provider.create(
          'MyUserPool',
          'AWS::Cognito::UserPool',
          props as Record<string, unknown>
        );

        expect(result.effectiveProperties).toBeUndefined();
      });

      describe('canonicalizeDesiredProperties', () => {
        it('narrows the desired bag to the same value the wire got', () => {
          const desired = provider.canonicalizeDesiredProperties('AWS::Cognito::UserPool', {
            MfaConfiguration: null,
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
          });
          expect(desired['MfaConfiguration']).toBe('OPTIONAL');
          expect(desired['EnabledMfas']).toEqual(['SOFTWARE_TOKEN_MFA']);
        });

        it('narrows a blank value the same way', () => {
          expect(
            provider.canonicalizeDesiredProperties('AWS::Cognito::UserPool', {
              MfaConfiguration: '',
              WebAuthnRelyingPartyID: 'auth.example.com',
            })['MfaConfiguration']
          ).toBe('OFF');
        });

        it('is silent -- the provisioning path already announced it', () => {
          provider.canonicalizeDesiredProperties('AWS::Cognito::UserPool', {
            MfaConfiguration: null,
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
          });
          expect(childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n')).toBe('');
        });

        it.each([
          ['a well-formed value', { MfaConfiguration: 'ON' }],
          ['an absent value', { UserPoolName: 'plain' }],
        ])('returns the input object unchanged for %s', (_label, props) => {
          const input = props as Record<string, unknown>;
          expect(provider.canonicalizeDesiredProperties('AWS::Cognito::UserPool', input)).toBe(
            input
          );
        });

        it('leaves another resource type alone', () => {
          const input = { MfaConfiguration: null };
          expect(provider.canonicalizeDesiredProperties('AWS::S3::Bucket', input)).toBe(input);
        });
      });
    });

    describe('post-create atomicity', () => {
      it('rolls back the pool (DeleteUserPool) when SetUserPoolMfaConfig fails', async () => {
        mockSend.mockResolvedValueOnce({
          UserPool: { Id: 'us-east-1_abc123', Arn: 'arn:rollback' },
        });
        mockSend.mockRejectedValueOnce(new Error('mfa boom'));
        mockSend.mockResolvedValueOnce({});

        await expect(
          provider.create('MyUserPool', 'AWS::Cognito::UserPool', {
            EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
          })
        ).rejects.toThrow('Failed to create Cognito User Pool MyUserPool');

        expect(mockSend).toHaveBeenCalledTimes(3);
        const rollbackCall = mockSend.mock.calls[2][0];
        expect(rollbackCall.constructor.name).toBe('DeleteUserPoolCommand');
        expect(rollbackCall.input.UserPoolId).toBe('us-east-1_abc123');
      });
    });

    describe('WebAuthnFactorConfiguration coverage (#2064)', () => {
      it('declares WebAuthnFactorConfiguration as handled, and nothing as unhandled', () => {
        expect(
          provider.handledProperties.get('AWS::Cognito::UserPool')?.has('WebAuthnFactorConfiguration')
        ).toBe(true);
        expect(provider.unhandledByDesign.get('AWS::Cognito::UserPool')).toBeUndefined();
      });
    });
  });

  describe('import (name-based lookup)', () => {
    beforeEach(() => {
      // `vi.clearAllMocks()` does not drop unconsumed `mockResolvedValueOnce` entries.
      mockSend.mockReset();
    });

    const importInput = (overrides: Record<string, unknown> = {}) => ({
      logicalId: 'MyUserPool',
      resourceType: 'AWS::Cognito::UserPool',
      stackName: 'MyStack',
      region: 'us-east-1',
      properties: {},
      ...overrides,
    });

    it('resolves an explicit --resource override via DescribeUserPool', async () => {
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Id: 'us-east-1_bbb222',
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_bbb222',
        },
      });

      const result = await provider.import(
        importInput({ knownPhysicalId: 'us-east-1_bbb222' })
      );

      expect(result).toStrictEqual({
        physicalId: 'us-east-1_bbb222',
        attributes: {
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_bbb222',
          ProviderName: 'cognito-idp.us-east-1.amazonaws.com/us-east-1_bbb222',
          ProviderURL: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_bbb222',
          UserPoolId: 'us-east-1_bbb222',
        },
      });
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend.mock.calls[0][0].constructor.name).toBe('DescribeUserPoolCommand');
    });

    it('matches Properties.UserPoolName against each pool Name', async () => {
      mockSend.mockResolvedValueOnce({
        UserPools: [
          { Id: 'us-east-1_aaa111', Name: 'other' },
          { Id: 'us-east-1_bbb222', Name: 'my-pool' },
        ],
      });
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Id: 'us-east-1_bbb222',
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_bbb222',
        },
      });

      const result = await provider.import(
        importInput({ properties: { UserPoolName: 'my-pool' } })
      );

      expect(result).toStrictEqual({
        physicalId: 'us-east-1_bbb222',
        attributes: {
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_bbb222',
          ProviderName: 'cognito-idp.us-east-1.amazonaws.com/us-east-1_bbb222',
          ProviderURL: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_bbb222',
          UserPoolId: 'us-east-1_bbb222',
        },
      });
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(mockSend.mock.calls[0][0].constructor.name).toBe('ListUserPoolsCommand');
      expect(mockSend.mock.calls[1][0].constructor.name).toBe('DescribeUserPoolCommand');
    });

    it('returns null when the matched pool is deleted between the list and the describe', async () => {
      mockSend
        .mockResolvedValueOnce({ UserPools: [{ Id: 'us-east-1_bbb222', Name: 'my-pool' }] })
        .mockRejectedValueOnce(new ResourceNotFoundException({ message: 'gone', $metadata: {} }));
      const result = await provider.import(importInput({ properties: { UserPoolName: 'my-pool' } }));
      expect(result).toBeNull();
    });

    it('folds the NextToken across pages until the name matches', async () => {
      mockSend
        .mockResolvedValueOnce({
          UserPools: [{ Id: 'us-east-1_aaa111', Name: 'other' }],
          NextToken: 'page-2',
        })
        .mockResolvedValueOnce({ UserPools: [{ Id: 'us-east-1_bbb222', Name: 'my-pool' }] })
        .mockResolvedValueOnce({
          UserPool: {
            Id: 'us-east-1_bbb222',
            Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_bbb222',
          },
        });

      const result = await provider.import(
        importInput({ properties: { UserPoolName: 'my-pool' } })
      );

      expect(result?.physicalId).toBe('us-east-1_bbb222');
      expect(mockSend).toHaveBeenCalledTimes(3);
      expect(mockSend.mock.calls[0][0].input.NextToken).toBeUndefined();
      expect(mockSend.mock.calls[1][0].input.NextToken).toBe('page-2');
    });

    it('returns null when no pool name matches', async () => {
      mockSend.mockResolvedValueOnce({
        UserPools: [
          { Id: 'us-east-1_aaa111', Name: 'other' },
          { Id: 'us-east-1_bbb222', Name: 'also-other' },
        ],
      });

      const result = await provider.import(
        importInput({ properties: { UserPoolName: 'my-pool' } })
      );

      expect(result).toBeNull();
    });

    it('returns null without any AWS call when no override and no UserPoolName', async () => {
      const result = await provider.import(importInput());

      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('Policies sub-key removal announcement (#1979)', () => {
    const REMOVAL_NEEDLE = 'no UpdateUserPool input can express that removal';

    function primeUpdate() {
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        UserPool: {
          Arn: 'arn:aws:cognito-idp:us-east-1:123456789012:userpool/us-east-1_abc123',
        },
      });
    }

    const warned = () => childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');

    async function updateWith(
      properties: Record<string, unknown>,
      previousProperties: Record<string, unknown>
    ) {
      return provider.update(
        'MyUserPool',
        'us-east-1_abc123',
        'AWS::Cognito::UserPool',
        properties,
        previousProperties
      );
    }

    it('announces a SignInPolicy removal and still sends no reset (CFn parity)', async () => {
      primeUpdate();

      await updateWith(
        { Policies: { PasswordPolicy: { MinimumLength: 12 } } },
        {
          Policies: {
            PasswordPolicy: { MinimumLength: 12 },
            SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] },
          },
        }
      );

      const messages = warned();
      expect(messages).toContain(
        'UserPool us-east-1_abc123: the desired configuration no longer declares Policies.SignInPolicy'
      );
      expect(messages).toContain(REMOVAL_NEEDLE);
      expect(messages).toContain('AllowedFirstAuthFactors: [PASSWORD]');
      expect(messages).toContain('keeps its current sign-in policy');
      expect(messages).toContain('CloudFormation is the same no-op');
      expect(messages).not.toContain('keeps its current password policy');
      expect(messages).not.toContain('Policies.PasswordPolicy');

      const updateCall = mockSend.mock.calls[0][0];
      expect(updateCall.constructor.name).toBe('UpdateUserPoolCommand');
      expect(updateCall.input.Policies).toEqual({ PasswordPolicy: { MinimumLength: 12 } });
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('announces a PasswordPolicy removal (the twin sub-key, same shape)', async () => {
      primeUpdate();

      await updateWith(
        { Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD'] } } },
        {
          Policies: {
            PasswordPolicy: { MinimumLength: 12, RequireSymbols: false },
            SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD'] },
          },
        }
      );

      const messages = warned();
      expect(messages).toContain(
        'UserPool us-east-1_abc123: the desired configuration no longer declares Policies.PasswordPolicy'
      );
      expect(messages).toContain('MinimumLength: 8');
      expect(messages).toContain('every character-class requirement enabled');
      expect(messages).toContain('TemporaryPasswordValidityDays: 7');
      expect(messages).toContain('keeps its current password policy');
      expect(messages).not.toContain('keeps its current sign-in policy');
      expect(messages).not.toContain('Policies.SignInPolicy');

      const updateCall = mockSend.mock.calls[0][0];
      expect(updateCall.input.Policies).toEqual({
        SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD'] },
      });
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('announces BOTH sub-keys when the whole Policies container is removed', async () => {
      primeUpdate();

      await updateWith(
        {},
        {
          Policies: {
            PasswordPolicy: { MinimumLength: 12 },
            SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] },
          },
        }
      );

      const messages = warned();
      expect(messages).toContain('Policies.PasswordPolicy');
      expect(messages).toContain('Policies.SignInPolicy');
      const removalWarnings = childLogger.warn.mock.calls.filter((c) =>
        String(c[0]).includes(REMOVAL_NEEDLE)
      );
      expect(removalWarnings).toHaveLength(2);

      const updateCall = mockSend.mock.calls[0][0];
      expect(updateCall.input.Policies).toBeUndefined();
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('does not announce on a value-only change (both sub-keys stay declared)', async () => {
      primeUpdate();

      await updateWith(
        {
          Policies: {
            PasswordPolicy: { MinimumLength: 14 },
            SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD'] },
          },
        },
        {
          Policies: {
            PasswordPolicy: { MinimumLength: 12 },
            SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] },
          },
        }
      );

      expect(warned()).toBe('');
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('does not announce when the sub-key was never declared (absent stays absent)', async () => {
      primeUpdate();

      await updateWith({}, {});

      expect(warned()).toBe('');
      const updateCall = mockSend.mock.calls[0][0];
      expect(updateCall.input.Policies).toBeUndefined();
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('announces even when the UpdateUserPool call itself fails', async () => {
      mockSend.mockRejectedValueOnce(new Error('InvalidParameterException: unrelated'));

      await expect(
        updateWith(
          { Policies: { PasswordPolicy: { MinimumLength: 12 } } },
          {
            Policies: {
              PasswordPolicy: { MinimumLength: 12 },
              SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] },
            },
          }
        )
      ).rejects.toThrow();

      expect(warned()).toContain(
        'UserPool us-east-1_abc123: the desired configuration no longer declares Policies.SignInPolicy'
      );
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend.mock.calls[0][0].constructor.name).toBe('UpdateUserPoolCommand');
    });

    it('agrees with the wire on BOTH sides of every shape (warn iff the wire drops it)', async () => {
      const previousDeclaring = {
        Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] } },
      };
      // `sends` is whether the shape puts `Policies.SignInPolicy` on the wire: the container and
      // then the sub-key must both be truthy.
      const shapes: Array<{ name: string; policies?: unknown; sends: boolean }> = [
        { name: 'container absent', sends: false },
        { name: 'container null', policies: null, sends: false },
        { name: 'container empty string', policies: '', sends: false },
        { name: 'container zero', policies: 0, sends: false },
        { name: 'container false', policies: false, sends: false },
        { name: 'container bare string', policies: 'Enabled', sends: false },
        { name: 'container empty array', policies: [], sends: false },
        { name: 'container empty object', policies: {}, sends: false },
        { name: 'sub-key null', policies: { SignInPolicy: null }, sends: false },
        { name: 'sub-key empty object', policies: { SignInPolicy: {} }, sends: true },
        {
          name: 'sub-key declared',
          policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD'] } },
          sends: true,
        },
      ];

      for (const shape of shapes) {
        const bag: Record<string, unknown> = 'policies' in shape ? { Policies: shape.policies } : {};

        mockSend.mockClear();
        childLogger.warn.mockClear();
        primeUpdate();
        await updateWith(bag, previousDeclaring);

        const updateCall = mockSend.mock.calls[0][0];
        const sends =
          updateCall.input.Policies !== undefined &&
          Boolean(updateCall.input.Policies['SignInPolicy']);
        expect(sends, `shape "${shape.name}": is the sub-key forwarded to UpdateUserPool?`).toBe(
          shape.sends
        );
        expect(
          { shape: shape.name, sends, announced: warned().includes('Policies.SignInPolicy') },
          `shape "${shape.name}" as DESIRED: announce exactly when the wire drops the sub-key`
        ).toEqual({ shape: shape.name, sends, announced: !sends });
        expect(mockSend).toHaveBeenCalledTimes(2);

        mockSend.mockClear();
        childLogger.warn.mockClear();
        primeUpdate();
        await updateWith({}, bag);

        expect(
          { shape: shape.name, sends, announced: warned().includes('Policies.SignInPolicy') },
          `shape "${shape.name}" as PREVIOUS: announce exactly when that shape HAD been sent`
        ).toEqual({ shape: shape.name, sends, announced: sends });
        expect(mockSend).toHaveBeenCalledTimes(2);
      }
    });
  });
});
