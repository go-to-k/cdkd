import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * Cloud Control reads the same verification text under two sets of keys.
 * WebAuthn settings live on the separate MFA configuration (#8325, #8326).
 * Removing MfaConfiguration with EnabledMfas turns MFA off (#8672). Without a
 * declared factor (an SMS pool's default) MFA stays on, on Cloud Control and
 * on the SDK route (`SdkPool`), as CloudFormation; a rollback restores OFF (#8681).
 *
 * covers: AWS::Cognito::UserPool, AWS::IAM::Role
 */
export class CcCognitoRemovalsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_UPDATE ?? 'nested';
    const nested = phase === 'nested' && process.env.CDKD_TEST_REMOVAL !== 'true';
    const legacy = phase === 'legacy' || phase === 'siblings';
    const mfa = phase === 'mfa' || phase === 'mfa-kept' || phase === 'mfa-invalid';
    // #8681: SMS MFA with no declared factor (`sms-mfa`), with SMS_MFA
    // (`sms-factor`), then both removed (`sms`); `rollback-sms` turns it on
    // again and fails after both pools are updated.
    const sms = phase.startsWith('sms') || phase === 'rollback-sms';
    const smsMfa = phase === 'sms-mfa' || phase === 'sms-factor' || phase === 'rollback-sms';
    const factor =
      phase === 'factor' || phase === 'rollback' || phase === 'rollback-factor' || mfa || sms;
    // Cognito assumes this role only to send SMS; the test never sends one.
    const externalId = `cdkd-${process.env.CDKD_TEST_RUN_ID ?? 'standalone'}`;
    const smsRole = new cdk.CfnResource(this, 'SmsRole', {
      type: 'AWS::IAM::Role',
      properties: {
        AssumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'cognito-idp.amazonaws.com' },
              Action: 'sts:AssumeRole',
              Condition: {
                StringEquals: { 'sts:ExternalId': externalId, 'aws:SourceAccount': this.account },
              },
            },
          ],
        },
        Policies: [
          {
            PolicyName: 'sms',
            PolicyDocument: {
              Version: '2012-10-17',
              Statement: [{ Effect: 'Allow', Action: 'sns:Publish', Resource: '*' }],
            },
          },
        ],
      },
    });
    smsRole.overrideLogicalId('SmsRole');
    smsRole.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const smsConfiguration = {
      SnsCallerArn: smsRole.getAtt('Arn'),
      ExternalId: externalId,
      SnsRegion: this.region,
    };
    const smsMfaProperties = {
      SmsConfiguration: sms ? smsConfiguration : undefined,
      MfaConfiguration: smsMfa ? 'OPTIONAL' : undefined,
      EnabledMfas: phase === 'sms-factor' ? ['SMS_MFA'] : undefined,
    };
    const preferred = phase === 'preferred' || phase === 'rollback-preferred';
    const pool = new cdk.CfnResource(this, 'Pool', {
      type: 'AWS::Cognito::UserPool',
      properties: {
        UserPoolName: `${id}-${process.env.CDKD_TEST_RUN_ID ?? 'standalone'}`,
        UserPoolTier: 'ESSENTIALS',
        AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
        UserPoolTags: { Probe: nested ? 'before' : 'after' },
        VerificationMessageTemplate: nested
          ? {
              DefaultEmailOption: 'CONFIRM_WITH_CODE',
              EmailSubject: 'Nested subject',
              EmailMessage: 'Nested code {####}',
            }
          : undefined,
        EmailVerificationMessage: legacy ? 'Legacy code {####}' : undefined,
        EmailVerificationSubject:
          phase === 'legacy' ? 'Legacy subject' : phase === 'rollback' ? 'Rollback subject' : undefined,
        SmsVerificationMessage: legacy ? 'SMS code {####}' : undefined,
        WebAuthnUserVerification: nested ? 'required' : preferred ? 'preferred' : undefined,
        WebAuthnFactorConfiguration: factor ? 'SINGLE_FACTOR' : undefined,
        // #8672: MFA on with a software-token factor; `mfa-kept` drops only the factor, and
        // `mfa-invalid` (#9041) fails because the pool has no SMS configuration.
        MfaConfiguration: mfa ? 'OPTIONAL' : undefined,
        EnabledMfas:
          phase === 'mfa'
            ? ['SOFTWARE_TOKEN_MFA']
            : phase === 'mfa-invalid'
              ? ['SMS_MFA']
              : undefined,
        ...(sms ? smsMfaProperties : {}),
      },
    });
    pool.overrideLogicalId('Pool');
    pool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    let sdkPool: cdk.CfnResource | undefined;
    if (sms) {
      // The same shapes on the SDK provider (not pinned to Cloud Control).
      sdkPool = new cdk.CfnResource(this, 'SdkPool', {
        type: 'AWS::Cognito::UserPool',
        properties: {
          UserPoolName: `${id}-${process.env.CDKD_TEST_RUN_ID ?? 'standalone'}-sdk`,
          UserPoolTier: 'ESSENTIALS',
          AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
          ...smsMfaProperties,
        },
      });
      sdkPool.overrideLogicalId('SdkPool');
      sdkPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }

    if (
      phase === 'rollback' ||
      phase === 'rollback-preferred' ||
      phase === 'rollback-factor' ||
      phase === 'rollback-sms'
    ) {
      // The Ref forces the update to finish first. Cognito forbids spaces
      // in group names, so no group is created.
      const group = new cdk.CfnResource(this, 'InvalidGroup', {
        type: 'AWS::Cognito::UserPoolGroup',
        properties: { UserPoolId: pool.ref, GroupName: 'invalid group' },
      });
      if (sdkPool) group.addDependency(sdkPool);
    }
  }
}
