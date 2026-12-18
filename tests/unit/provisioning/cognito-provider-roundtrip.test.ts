import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { UpdateUserPoolCommand } from '@aws-sdk/client-cognito-identity-provider';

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

const PHYS_ID = 'us-east-1_abcd';

describe('CognitoUserPoolProvider read-update round-trip', () => {
  let provider: CognitoUserPoolProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new CognitoUserPoolProvider();
  });

  // Mechanical guard for Class 2 placeholder regression on
  // structurally-incomplete-when-empty sub-objects. See
  // docs/provider-rules.md#read-update-round-trip-test-mandatory-for-any-provider-with-readcurrentstate.
  //
  // `SmsConfiguration: {}` would be rejected by UpdateUserPool with
  // "Required attribute SnsCallerArn missing" because SnsCallerArn is
  // a required sub-field. The provider must NOT include an empty-object
  // placeholder on the round-trip update.
  it('Class 2 — SmsConfiguration empty-object placeholder is NOT shipped on round-trip', async () => {
    // The DescribeUserPool inside update() returns enough to build the
    // post-update attributes block.
    mockSend.mockResolvedValueOnce({}); // UpdateUserPool
    mockSend.mockResolvedValueOnce({
      UserPool: { Arn: `arn:aws:cognito-idp:us-east-1:0:userpool/${PHYS_ID}` },
    }); // DescribeUserPool

    const observed = {
      UserPoolName: 'p',
      AutoVerifiedAttributes: [],
      UsernameAttributes: [],
      AliasAttributes: [],
      Policies: {},
      LambdaConfig: {},
      MfaConfiguration: 'OFF',
      AdminCreateUserConfig: {},
      AccountRecoverySetting: {},
      UserAttributeUpdateSettings: {},
      DeletionProtection: 'INACTIVE',
      EmailConfiguration: {},
      SmsConfiguration: {}, // Class 2 placeholder
      VerificationMessageTemplate: {},
      UsernameConfiguration: {},
      DeviceConfiguration: {},
      UserPoolAddOns: {}, // Class 2 placeholder
      EmailVerificationMessage: '',
      EmailVerificationSubject: '',
      SmsAuthenticationMessage: '',
      SmsVerificationMessage: '',
      UserPoolTags: {},
    };

    await provider.update('L', PHYS_ID, 'AWS::Cognito::UserPool', observed, observed);

    const updateCall = mockSend.mock.calls.find(
      (c) => c[0] instanceof UpdateUserPoolCommand
    );
    expect(updateCall).toBeDefined();
    const input = updateCall![0].input as Record<string, unknown>;

    // Class 2: empty-object placeholders must NOT reach the wire.
    expect(input.SmsConfiguration).toBeUndefined();
    expect(input.UserPoolAddOns).toBeUndefined();
  });

  // go-to-k/cdkd#8617: AWS stores `DeviceConfiguration: {}` as both members
  // false, which turns device remembering ON. The read-back's placeholder
  // (drift --revert) or a state record's (rollback replay) is left out, so it
  // stays off; a template's declared `{}` is sent as create sends it.
  it('a state-borne DeviceConfiguration placeholder is left out of UpdateUserPool, a declared one is sent', async () => {
    const send = async (context?: { desiredFromAwsReadback?: boolean; replayingState?: boolean }) => {
      mockSend.mockReset();
      mockSend.mockResolvedValueOnce({}); // UpdateUserPool
      mockSend.mockResolvedValueOnce({
        UserPool: { Arn: `arn:aws:cognito-idp:us-east-1:0:userpool/${PHYS_ID}` },
      }); // DescribeUserPool
      const bag = { UserPoolName: 'p', DeviceConfiguration: {} };
      await provider.update('L', PHYS_ID, 'AWS::Cognito::UserPool', bag, bag, context);
      const call = mockSend.mock.calls.find((c) => c[0] instanceof UpdateUserPoolCommand);
      return (call![0].input as Record<string, unknown>).DeviceConfiguration;
    };
    expect(await send({ desiredFromAwsReadback: true })).toBeUndefined();
    // A rollback replaying a state record that holds the placeholder.
    expect(await send({ replayingState: true })).toBeUndefined();
    expect(await send()).toEqual({});
  });

  // Mechanical guard for Class 2 — non-empty SmsConfiguration / UserPoolAddOns
  // (i.e. the user has actually configured them) MUST still reach AWS.
  // Otherwise the sanitize would silently swallow legitimate updates.
  it('Class 2 — non-empty SmsConfiguration / UserPoolAddOns still reach UpdateUserPool', async () => {
    mockSend.mockResolvedValueOnce({}); // UpdateUserPool
    mockSend.mockResolvedValueOnce({
      UserPool: { Arn: `arn:aws:cognito-idp:us-east-1:0:userpool/${PHYS_ID}` },
    }); // DescribeUserPool

    const observed = {
      UserPoolName: 'p',
      SmsConfiguration: { SnsCallerArn: 'arn:aws:iam::0:role/SmsRole' },
      UserPoolAddOns: { AdvancedSecurityMode: 'ENFORCED' },
      DeviceConfiguration: { ChallengeRequiredOnNewDevice: true },
    };

    await provider.update('L', PHYS_ID, 'AWS::Cognito::UserPool', observed, observed);

    const updateCall = mockSend.mock.calls.find(
      (c) => c[0] instanceof UpdateUserPoolCommand
    );
    expect(updateCall).toBeDefined();
    const input = updateCall![0].input as Record<string, unknown>;

    expect(input.SmsConfiguration).toEqual({ SnsCallerArn: 'arn:aws:iam::0:role/SmsRole' });
    expect(input.UserPoolAddOns).toEqual({ AdvancedSecurityMode: 'ENFORCED' });
    expect(input.DeviceConfiguration).toEqual({ ChallengeRequiredOnNewDevice: true });
  });

  // Issue #6645. When state has `EmailVerificationMessage: ''` (the
  // placeholder for "unset") and AWS has a message added out of band,
  // `cdkd drift --revert` pushes `''` back through update(). AWS REFUSES
  // `''` for all four members (minimum length + pattern, measured), and an
  // `UpdateUserPool` OMITTING a member clears it (measured, and what
  // CloudFormation does on removal), so the placeholder is left off the wire
  // and the omission is the clear.
  it('empty-string message placeholders are left off UpdateUserPool, omission clears them', async () => {
    mockSend.mockResolvedValueOnce({}); // UpdateUserPool
    mockSend.mockResolvedValueOnce({
      UserPool: { Arn: `arn:aws:cognito-idp:us-east-1:0:userpool/${PHYS_ID}` },
    }); // DescribeUserPool

    const observed = {
      UserPoolName: 'p',
      EmailVerificationMessage: '',
      EmailVerificationSubject: '',
      SmsAuthenticationMessage: '',
      SmsVerificationMessage: '',
    };

    await provider.update('L', PHYS_ID, 'AWS::Cognito::UserPool', observed, observed);

    const updateCall = mockSend.mock.calls.find(
      (c) => c[0] instanceof UpdateUserPoolCommand
    );
    expect(updateCall).toBeDefined();
    const input = updateCall![0].input as Record<string, unknown>;

    for (const member of [
      'EmailVerificationMessage',
      'EmailVerificationSubject',
      'SmsAuthenticationMessage',
      'SmsVerificationMessage',
    ]) {
      expect(input, member).not.toHaveProperty(member);
    }
  });

  it('a non-empty message (an out-of-band change being reverted) still reaches UpdateUserPool', async () => {
    mockSend.mockResolvedValueOnce({});
    mockSend.mockResolvedValueOnce({
      UserPool: { Arn: `arn:aws:cognito-idp:us-east-1:0:userpool/${PHYS_ID}` },
    });
    const desired = {
      UserPoolName: 'p',
      EmailVerificationMessage: 'code {####}',
      EmailVerificationSubject: 'subject',
      SmsAuthenticationMessage: 'auth {####}',
      SmsVerificationMessage: 'sms {####}',
    };
    await provider.update('L', PHYS_ID, 'AWS::Cognito::UserPool', desired, desired);
    const input = mockSend.mock.calls.find((c) => c[0] instanceof UpdateUserPoolCommand)![0]
      .input as Record<string, unknown>;
    expect(input).toMatchObject({
      EmailVerificationMessage: 'code {####}',
      EmailVerificationSubject: 'subject',
      SmsAuthenticationMessage: 'auth {####}',
      SmsVerificationMessage: 'sms {####}',
    });
  });

  // Full no-drift round-trip: every always-emit placeholder from
  // readCurrentState's minimum-response output goes straight back
  // through update() and AWS receives no rejection-shaped value.
  it('full round-trip on minimum-response observed snapshot ships no AWS-rejection-shaped values', async () => {
    mockSend.mockResolvedValueOnce({}); // UpdateUserPool
    mockSend.mockResolvedValueOnce({
      UserPool: { Arn: `arn:aws:cognito-idp:us-east-1:0:userpool/${PHYS_ID}` },
    }); // DescribeUserPool

    // Mirrors the "AWS minimum response" key set asserted in
    // cognito-provider-readcurrentstate.test.ts (incl. the #609 backfill keys
    // emitted as empty placeholders).
    const observed = {
      UserPoolName: 'p',
      AutoVerifiedAttributes: [],
      UsernameAttributes: [],
      AliasAttributes: [],
      Policies: {},
      LambdaConfig: {},
      MfaConfiguration: 'OFF',
      AdminCreateUserConfig: {},
      AccountRecoverySetting: {},
      UserAttributeUpdateSettings: {},
      DeletionProtection: 'INACTIVE',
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
      UserPoolTier: 'ESSENTIALS',
      EnabledMfas: [],
      EmailAuthenticationMessage: '',
      EmailAuthenticationSubject: '',
      WebAuthnRelyingPartyID: '',
      WebAuthnUserVerification: '',
      WebAuthnFactorConfiguration: '',
    };

    await expect(
      provider.update('L', PHYS_ID, 'AWS::Cognito::UserPool', observed, observed)
    ).resolves.toBeDefined();

    // The empty MFA placeholders must NOT trigger a SetUserPoolMfaConfig on a
    // no-drift round-trip (truthy gate in buildMfaConfigRequest). Only
    // UpdateUserPool + DescribeUserPool should have been issued.
    const mfaCall = mockSend.mock.calls.find(
      (c) => c[0].constructor.name === 'SetUserPoolMfaConfigCommand'
    );
    expect(mfaCall).toBeUndefined();

    const updateCall = mockSend.mock.calls.find(
      (c) => c[0] instanceof UpdateUserPoolCommand
    );
    expect(updateCall).toBeDefined();
    const input = updateCall![0].input as Record<string, unknown>;

    // The known AWS-rejection-shaped values are the empty placeholders
    // for required-sub-field types.
    expect(input.SmsConfiguration).toBeUndefined();
    expect(input.UserPoolAddOns).toBeUndefined();

    // UserPoolId is always set (sanity).
    expect(input.UserPoolId).toBe(PHYS_ID);
  });
});
