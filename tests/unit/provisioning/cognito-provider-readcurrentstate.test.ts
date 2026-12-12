import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeUserPoolCommand,
  GetUserPoolMfaConfigCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-cognito-identity-provider';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-cognito-identity-provider', async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, unknown>;
  return {
    ...orig,
    CognitoIdentityProviderClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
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

import { CognitoUserPoolProvider } from '../../../src/provisioning/providers/cognito-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

describe('KeyConfiguration / IssuerConfiguration drift (#2762)', () => {
  const readback = {
    KeyConfiguration: { KeyType: 'AWS_OWNED_KEY' },
    IssuerConfiguration: { Type: 'ORIGINAL' },
  };

  it('an observed baseline written before cdkd read them reports nothing on upgrade', () => {
    expect(calculateResourceDrift({ UserPoolName: 'p' }, { UserPoolName: 'p', ...readback })).toEqual([]);
  });

  it('a baseline holding them reports a console change', () => {
    const changes = calculateResourceDrift(readback, {
      ...readback,
      IssuerConfiguration: { Type: 'UPDATED' },
    });
    expect(changes.map((c) => c.path)).toEqual(['IssuerConfiguration.Type']);
  });
});

describe('DcrConfiguration drift (PR #6630)', () => {
  it('the OpenDcrEnabled AWS fills in is no drift against a template-only baseline', () => {
    const declared = { DcrConfiguration: { EnableStatus: 'Enabled' } };
    const readback = { DcrConfiguration: { EnableStatus: 'Enabled', OpenDcrEnabled: false } };
    expect(calculateResourceDrift(declared, readback)).toEqual([]);
  });

  it('a console switch-off is drift', () => {
    const changes = calculateResourceDrift(
      { DcrConfiguration: { EnableStatus: 'Enabled', OpenDcrEnabled: false } },
      { DcrConfiguration: { EnableStatus: 'Disabled', OpenDcrEnabled: false } }
    );
    expect(changes.map((c) => c.path)).toEqual(['DcrConfiguration.EnableStatus']);
  });
});

describe('AcrConfiguration drift (PR #8109)', () => {
  const DEFAULTS = {
    Level1: { AcrValue: 'urn:cognito:loa:1' },
    Level2: { AcrValue: 'urn:cognito:loa:2' },
    Level3: { AcrValue: 'urn:cognito:loa:3' },
    Level4: { AcrValue: 'urn:cognito:loa:4' },
  };

  it('an observed baseline written before cdkd read it reports nothing on upgrade', () => {
    expect(
      calculateResourceDrift({ UserPoolName: 'p' }, { UserPoolName: 'p', AcrConfiguration: DEFAULTS })
    ).toEqual([]);
  });

  it('a console rename of a level is drift', () => {
    const changes = calculateResourceDrift(
      { AcrConfiguration: DEFAULTS },
      { AcrConfiguration: { ...DEFAULTS, Level2: { AcrValue: 'urn:example:l2' } } }
    );
    expect(changes.map((c) => c.path)).toEqual(['AcrConfiguration.Level2.AcrValue']);
  });
});

describe('CognitoUserPoolProvider.readCurrentState', () => {
  let provider: CognitoUserPoolProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    // go-to-k/cdkd#6759: a follow-up read the test does not script answers "nothing
    // configured" (a failed sub-read now rejects the read, so `undefined` would be a TypeError).
    mockSend.mockResolvedValue({});
    provider = new CognitoUserPoolProvider();
  });

  it('returns CFn-shaped UserPool fields from DescribeUserPool (happy path)', async () => {
    mockSend.mockResolvedValueOnce({
      UserPool: {
        Id: 'us-east-1_abcd',
        Name: 'my-pool',
        AutoVerifiedAttributes: ['email'],
        UsernameAttributes: ['email'],
        Policies: { PasswordPolicy: { MinimumLength: 8 } },
        MfaConfiguration: 'OFF',
        DeletionProtection: 'ACTIVE',
        // AWS-managed fields, must NOT surface:
        Arn: 'arn:aws:cognito-idp:us-east-1:123:userpool/us-east-1_abcd',
        CreationDate: new Date(),
        EstimatedNumberOfUsers: 0,
      },
    });
    // GetUserPoolMfaConfig (second call): empty MFA config.
    mockSend.mockResolvedValueOnce({});

    const result = await provider.readCurrentState(
      'us-east-1_abcd',
      'PoolLogical',
      'AWS::Cognito::UserPool'
    );

    expect(mockSend.mock.calls[0]?.[0]).toBeInstanceOf(DescribeUserPoolCommand);
    expect(mockSend.mock.calls[1]?.[0]).toBeInstanceOf(GetUserPoolMfaConfigCommand);
    // Both reads address the PHYSICAL id, never the logical id passed beside
    // it (the class delegates to `cognito/read-state.ts` positionally).
    expect(mockSend.mock.calls[0]?.[0].input).toEqual({ UserPoolId: 'us-east-1_abcd' });
    expect(mockSend.mock.calls[1]?.[0].input).toEqual({ UserPoolId: 'us-east-1_abcd' });
    expect(result).toEqual({
      UserPoolName: 'my-pool',
      AutoVerifiedAttributes: ['email'],
      UsernameAttributes: ['email'],
      AliasAttributes: [],
      Policies: { PasswordPolicy: { MinimumLength: 8 } },
      LambdaConfig: {},
      MfaConfiguration: 'OFF',
      AdminCreateUserConfig: {},
      AccountRecoverySetting: {},
      UserAttributeUpdateSettings: {},
      DeletionProtection: 'ACTIVE',
      EmailConfiguration: {},
      SmsConfiguration: {},
      VerificationMessageTemplate: {},
      UsernameConfiguration: {},
      DeviceConfiguration: {},
      UserPoolAddOns: {},
      EmailVerificationMessage: '',
      EmailVerificationSubject: '',
      SmsAuthenticationMessage: '',
      SmsVerificationMessage: '',
      UserPoolTags: {},
      // #609 backfill keys (UserPoolTier from Describe; MFA keys from
      // GetUserPoolMfaConfig — empty config above so defaults emit).
      UserPoolTier: 'ESSENTIALS',
      EnabledMfas: [],
      EmailAuthenticationMessage: '',
      EmailAuthenticationSubject: '',
      WebAuthnRelyingPartyID: '',
      WebAuthnUserVerification: '',
      WebAuthnFactorConfiguration: '',
    });
  });

  it('reconstructs EnabledMfas + email/WebAuthn keys from GetUserPoolMfaConfig', async () => {
    mockSend.mockResolvedValueOnce({
      UserPool: {
        Id: 'us-east-1_abcd',
        Name: 'my-pool',
        UserPoolTier: 'PLUS',
        KeyConfiguration: {
          KeyType: 'CUSTOMER_MANAGED_KEY',
          KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/k',
        },
        IssuerConfiguration: { Type: 'UPDATED' },
        DcrConfiguration: { EnableStatus: 'Disabled', OpenDcrEnabled: false },
      },
    });
    mockSend.mockResolvedValueOnce({
      SmsMfaConfiguration: { SmsConfiguration: { SnsCallerArn: 'arn:sms' } },
      SoftwareTokenMfaConfiguration: { Enabled: true },
      EmailMfaConfiguration: { Message: 'code {####}', Subject: 'Your code' },
      WebAuthnConfiguration: {
        RelyingPartyId: 'auth.example.com',
        UserVerification: 'required',
        FactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
      },
    });

    const result = (await provider.readCurrentState(
      'us-east-1_abcd',
      'PoolLogical',
      'AWS::Cognito::UserPool'
    )) as Record<string, unknown>;

    expect(result['UserPoolTier']).toBe('PLUS');
    expect(result['KeyConfiguration']).toEqual({
      KeyType: 'CUSTOMER_MANAGED_KEY',
      KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/k',
    });
    expect(result['IssuerConfiguration']).toEqual({ Type: 'UPDATED' });
    expect(result['DcrConfiguration']).toEqual({ EnableStatus: 'Disabled', OpenDcrEnabled: false });
    expect(result['EnabledMfas']).toEqual(['SMS_MFA', 'SOFTWARE_TOKEN_MFA', 'EMAIL_OTP']);
    expect(result['EmailAuthenticationMessage']).toBe('code {####}');
    expect(result['EmailAuthenticationSubject']).toBe('Your code');
    expect(result['WebAuthnRelyingPartyID']).toBe('auth.example.com');
    expect(result['WebAuthnUserVerification']).toBe('required');
    expect(result['WebAuthnFactorConfiguration']).toBe('MULTI_FACTOR_WITH_USER_VERIFICATION');
  });

  // Issue #1924: the EmailMfaConfiguration block IS the email-OTP factor --
  // `EmailMfaConfigType` has no enable flag -- so a block carrying only a
  // message reads back as EMAIL_OTP, which is what the write side enabled by
  // sending it for a bare EmailAuthenticationMessage.
  it('reads a message-only EmailMfaConfiguration block back as the EMAIL_OTP factor', async () => {
    mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abcd', Name: 'my-pool' } });
    mockSend.mockResolvedValueOnce({
      MfaConfiguration: 'OPTIONAL',
      EmailMfaConfiguration: { Message: 'code {####}' },
    });

    const result = (await provider.readCurrentState(
      'us-east-1_abcd',
      'PoolLogical',
      'AWS::Cognito::UserPool'
    )) as Record<string, unknown>;

    expect(result['EnabledMfas']).toEqual(['EMAIL_OTP']);
    expect(result['EmailAuthenticationMessage']).toBe('code {####}');
    expect(result['EmailAuthenticationSubject']).toBe('');
  });

  // The negative: no block, no factor -- and a present SoftwareToken block with
  // Enabled false is not a factor either, since THAT type does carry a flag.
  it('reports no EMAIL_OTP when the block is absent', async () => {
    mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abcd', Name: 'my-pool' } });
    mockSend.mockResolvedValueOnce({
      MfaConfiguration: 'OFF',
      SoftwareTokenMfaConfiguration: { Enabled: false },
    });

    const result = (await provider.readCurrentState(
      'us-east-1_abcd',
      'PoolLogical',
      'AWS::Cognito::UserPool'
    )) as Record<string, unknown>;

    expect(result['EnabledMfas']).toEqual([]);
  });

  // PR #8109: DescribeUserPool reports all four levels, defaults merged in,
  // on every pool (measured); emitted as read, absent when AWS omits it.
  it('reads AcrConfiguration back as DescribeUserPool reports it, and omits it when absent', async () => {
    const acr = {
      Level1: { AcrValue: 'urn:example:l1' },
      Level2: { AcrValue: 'urn:cognito:loa:2' },
      Level3: { AcrValue: 'urn:cognito:loa:3' },
      Level4: { AcrValue: 'urn:cognito:loa:4' },
    };
    mockSend.mockResolvedValueOnce({
      UserPool: { Id: 'us-east-1_abcd', Name: 'my-pool', AcrConfiguration: acr },
    });
    mockSend.mockResolvedValueOnce({});
    const withAcr = (await provider.readCurrentState(
      'us-east-1_abcd',
      'PoolLogical',
      'AWS::Cognito::UserPool'
    )) as Record<string, unknown>;
    expect(withAcr['AcrConfiguration']).toEqual(acr);

    mockSend.mockResolvedValueOnce({ UserPool: { Id: 'us-east-1_abcd', Name: 'my-pool' } });
    mockSend.mockResolvedValueOnce({});
    const without = (await provider.readCurrentState(
      'us-east-1_abcd',
      'PoolLogical',
      'AWS::Cognito::UserPool'
    )) as Record<string, unknown>;
    expect('AcrConfiguration' in without).toBe(false);
  });

  it('skips MFA-derived keys (still returns Describe fields) when GetUserPoolMfaConfig answers not-found', async () => {
    mockSend.mockResolvedValueOnce({
      UserPool: { Id: 'us-east-1_abcd', Name: 'my-pool', UserPoolTier: 'LITE' },
    });
    mockSend.mockRejectedValueOnce(
      new ResourceNotFoundException({ message: 'gone', $metadata: {} })
    );

    const result = (await provider.readCurrentState(
      'us-east-1_abcd',
      'PoolLogical',
      'AWS::Cognito::UserPool'
    )) as Record<string, unknown>;

    expect(result['UserPoolTier']).toBe('LITE');
    expect(result['UserPoolName']).toBe('my-pool');
    expect('EnabledMfas' in result).toBe(false);
    expect('WebAuthnRelyingPartyID' in result).toBe(false);
  });

  it('rejects the read when GetUserPoolMfaConfig fails for another reason', async () => {
    // go-to-k/cdkd#6759: only the not-found code skips the MFA-derived keys.
    mockSend.mockResolvedValueOnce({
      UserPool: { Id: 'us-east-1_abcd', Name: 'my-pool', UserPoolTier: 'LITE' },
    });
    mockSend.mockRejectedValueOnce(new Error('AccessDenied on MFA API'));

    await expect(
      provider.readCurrentState('us-east-1_abcd', 'PoolLogical', 'AWS::Cognito::UserPool')
    ).rejects.toThrow('AccessDenied on MFA API');
  });

  it('returns RESOURCE_NOT_FOUND when pool is gone', async () => {
    mockSend.mockRejectedValueOnce(
      new ResourceNotFoundException({ message: 'gone', $metadata: {} })
    );

    const result = await provider.readCurrentState(
      'us-east-1_gone',
      'PoolLogical',
      'AWS::Cognito::UserPool'
    );

    expect(result).toBe(RESOURCE_NOT_FOUND);
  });

  it('still rethrows a non-NotFound DescribeUserPool error', async () => {
    mockSend.mockRejectedValueOnce(
      Object.assign(new Error('denied'), { name: 'AccessDeniedException' })
    );

    await expect(
      provider.readCurrentState('us-east-1_x', 'PoolLogical', 'AWS::Cognito::UserPool')
    ).rejects.toThrow('denied');
  });

  it('returns undefined for unsupported resource types', async () => {
    const result = await provider.readCurrentState(
      'client-id',
      'ClientLogical',
      'AWS::Cognito::UserPoolClient'
    );

    expect(result).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('surfaces UserPoolTags as a map with aws:* filtered out', async () => {
    mockSend.mockResolvedValueOnce({
      UserPool: {
        Id: 'us-east-1_abcd',
        Name: 'my-pool',
        UserPoolTags: { Foo: 'Bar', 'aws:cdk:path': 'MyStack/MyPool/Resource' },
      },
    });

    const result = (await provider.readCurrentState(
      'us-east-1_abcd',
      'PoolLogical',
      'AWS::Cognito::UserPool'
    )) as Record<string, unknown> | undefined;

    expect(result?.UserPoolTags).toEqual({ Foo: 'Bar' });
  });

  it('emits empty UserPoolTags placeholder when DescribeUserPool returns no user tags', async () => {
    mockSend.mockResolvedValueOnce({
      UserPool: {
        Id: 'us-east-1_abcd',
        Name: 'my-pool',
        UserPoolTags: { 'aws:cdk:path': 'MyStack/MyPool/Resource' },
      },
    });

    const result = (await provider.readCurrentState(
      'us-east-1_abcd',
      'PoolLogical',
      'AWS::Cognito::UserPool'
    )) as Record<string, unknown> | undefined;

    expect(result?.UserPoolTags).toEqual({});
  });

  // Structural regression test for the always-emit-placeholder convention
  // (docs/provider-rules.md#readcurrentstate-for-drift-detection). Ensures every user-controllable
  // top-level CFn key is present in the result even when AWS returns
  // the resource with all optional fields undefined / empty. A future
  // refactor that drops a placeholder for any of these keys must update
  // this test consciously — silent regression is structurally prevented.
  //
  // Note: `Schema` is intentionally NOT in the expected key set. The
  // provider only emits Schema when SchemaAttributes is non-empty
  // (immutable on create — emitting an empty array here would surface
  // as a phantom diff on every never-customized pool).
  it('emits placeholders for every user-controllable top-level key on AWS minimum response', async () => {
    mockSend.mockResolvedValueOnce({
      UserPool: {
        Id: 'us-east-1_x',
        Name: 'p',
        // Every other field deliberately undefined.
      },
    });
    // GetUserPoolMfaConfig — empty (no MFA factors / WebAuthn configured).
    mockSend.mockResolvedValueOnce({});

    const result = (await provider.readCurrentState(
      'us-east-1_x',
      'PoolLogical',
      'AWS::Cognito::UserPool'
    )) as Record<string, unknown> | undefined;

    // No `{}` placeholder for KeyConfiguration / IssuerConfiguration (#2762):
    // UpdateUserPool refuses an empty block, so a revert could not send one.
    // Nor for DcrConfiguration (PR #6630): AWS reads `{}` as registration ON.
    expect(Object.keys(result ?? {}).sort()).toEqual(
      [
        'AccountRecoverySetting',
        'AdminCreateUserConfig',
        'AliasAttributes',
        'AutoVerifiedAttributes',
        'DeletionProtection',
        'DeviceConfiguration',
        'EmailAuthenticationMessage',
        'EmailAuthenticationSubject',
        'EmailConfiguration',
        'EmailVerificationMessage',
        'EmailVerificationSubject',
        'EnabledMfas',
        'LambdaConfig',
        'MfaConfiguration',
        'Policies',
        'SmsAuthenticationMessage',
        'SmsConfiguration',
        'SmsVerificationMessage',
        'UserAttributeUpdateSettings',
        'UserPoolAddOns',
        'UserPoolName',
        'UserPoolTags',
        'UserPoolTier',
        'UsernameAttributes',
        'UsernameConfiguration',
        'VerificationMessageTemplate',
        'WebAuthnFactorConfiguration',
        'WebAuthnRelyingPartyID',
        'WebAuthnUserVerification',
      ].sort()
    );
    expect(result?.UserPoolName).toBe('p');
    expect(result?.AutoVerifiedAttributes).toEqual([]);
    expect(result?.UsernameAttributes).toEqual([]);
    expect(result?.AliasAttributes).toEqual([]);
    expect(result?.Policies).toEqual({});
    expect(result?.LambdaConfig).toEqual({});
    expect(result?.MfaConfiguration).toBe('OFF');
    expect(result?.AdminCreateUserConfig).toEqual({});
    expect(result?.AccountRecoverySetting).toEqual({});
    expect(result?.UserAttributeUpdateSettings).toEqual({});
    expect(result?.DeletionProtection).toBe('INACTIVE');
    expect(result?.EmailConfiguration).toEqual({});
    expect(result?.SmsConfiguration).toEqual({});
    expect(result?.VerificationMessageTemplate).toEqual({});
    expect(result?.UsernameConfiguration).toEqual({});
    expect(result?.DeviceConfiguration).toEqual({});
    expect(result?.UserPoolAddOns).toEqual({});
    expect(result?.EmailVerificationMessage).toBe('');
    expect(result?.EmailVerificationSubject).toBe('');
    expect(result?.SmsAuthenticationMessage).toBe('');
    expect(result?.SmsVerificationMessage).toBe('');
    expect(result?.UserPoolTags).toEqual({});
  });
});
