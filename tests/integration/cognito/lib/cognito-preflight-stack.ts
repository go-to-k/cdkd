import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';

/**
 * One arm per deploy: the first resource failure cancels pending siblings, so a combined update
 * could leave a refusal unexercised.
 */
export class CognitoPreflightStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Not keyed on CDKD_TEST_UPDATE: CognitoStack's update phase sets it and synthesizes this app
    // too.
    const arm = process.env.CDKD_TEST_PREFLIGHT_ARM;
    // F, G, H run in order and synthesize every pool, so later arms must keep earlier changes or
    // they silently revert them.
    const afterF = arm === 'F' || arm === 'G' || arm === 'H';
    const afterG = arm === 'G' || arm === 'H';

    // Keep enabledMfas on arm A, else it is an accepted MFA downgrade. Base omits
    // AutoVerifiedAttributes so the canary shows.
    const preflightOffPool = new cognito.CfnUserPool(this, 'PreflightOffPool', {
      userPoolName: `cdkd-test-mfa-preflight-off-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      enabledMfas: ['SOFTWARE_TOKEN_MFA'],
      mfaConfiguration: arm === 'A' ? 'OFF' : 'OPTIONAL',
      ...(arm === 'A' ? { autoVerifiedAttributes: ['email'] } : {}),
    });
    preflightOffPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const preflightSignInPool = new cognito.CfnUserPool(this, 'PreflightSignInPool', {
      userPoolName: `cdkd-test-mfa-preflight-signin-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      enabledMfas: ['SOFTWARE_TOKEN_MFA'],
      mfaConfiguration: 'ON',
      ...(afterG ? { webAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION' } : {}),
      policies: {
        signInPolicy: {
          allowedFirstAuthFactors:
            arm === 'B'
              ? ['PASSWORD', 'EMAIL_OTP']
              : afterG
                ? ['PASSWORD', 'WEB_AUTHN']
                : ['PASSWORD'],
        },
      },
    });
    preflightSignInPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Keep OPTIONAL: AWS accepts EMAIL_OTP unless MFA is ON, and this control guards against
    // over-refusal.
    const preflightOptionalEmailOtpPool = new cognito.CfnUserPool(
      this,
      'PreflightOptionalEmailOtpPool',
      {
        userPoolName: `cdkd-test-mfa-preflight-optional-${cdk.Aws.ACCOUNT_ID}`,
        userPoolTier: 'ESSENTIALS',
        enabledMfas: ['SOFTWARE_TOKEN_MFA'],
        mfaConfiguration: 'OPTIONAL',
        policies: {
          signInPolicy: {
            allowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'],
          },
        },
      }
    );
    preflightOptionalEmailOtpPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Keep OPTIONAL: with SINGLE_FACTOR, AWS rejects MFA ON when WEB_AUTHN is an allowed first
    // factor.
    const preflightWebAuthnPool = new cognito.CfnUserPool(this, 'PreflightWebAuthnPool', {
      userPoolName: `cdkd-test-mfa-preflight-webauthn-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      enabledMfas: ['SOFTWARE_TOKEN_MFA'],
      mfaConfiguration: 'OPTIONAL',
      webAuthnRelyingPartyId: 'preflight.cdkd.example.com',
      webAuthnUserVerification: 'required',
      policies: {
        signInPolicy: {
          allowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'],
        },
      },
    });
    preflightWebAuthnPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const preflightWebAuthnOnPool = new cognito.CfnUserPool(this, 'PreflightWebAuthnOnPool', {
      userPoolName: `cdkd-test-mfa-preflight-webauthn-on-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      enabledMfas: ['SOFTWARE_TOKEN_MFA'],
      mfaConfiguration: arm === 'H' ? 'OPTIONAL' : 'ON',
      webAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
      policies: {
        signInPolicy: {
          allowedFirstAuthFactors:
            arm === 'H' ? ['PASSWORD', 'WEB_AUTHN', 'EMAIL_OTP'] : ['PASSWORD', 'WEB_AUTHN'],
        },
      },
    });
    preflightWebAuthnOnPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Base must be OPTIONAL: from ON, UpdateUserPool atomically refuses to add WEB_AUTHN, leaving
    // no partial apply to test.
    const webAuthnArm = arm === 'D' || afterF;
    const preflightWebAuthnSinglePool = new cognito.CfnUserPool(
      this,
      'PreflightWebAuthnSinglePool',
      {
        userPoolName: `cdkd-test-mfa-preflight-webauthn-single-${cdk.Aws.ACCOUNT_ID}`,
        userPoolTier: 'ESSENTIALS',
        enabledMfas: ['SOFTWARE_TOKEN_MFA'],
        mfaConfiguration: webAuthnArm ? 'ON' : 'OPTIONAL',
        ...(afterF ? { webAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION' } : {}),
        policies: {
          signInPolicy: {
            allowedFirstAuthFactors: webAuthnArm ? ['PASSWORD', 'WEB_AUTHN'] : ['PASSWORD'],
          },
        },
      }
    );
    preflightWebAuthnSinglePool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const preflightLivePolicyPool = new cognito.CfnUserPool(this, 'PreflightLivePolicyPool', {
      userPoolName: `cdkd-test-mfa-preflight-live-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      enabledMfas: ['SOFTWARE_TOKEN_MFA'],
      mfaConfiguration: arm === 'E' ? 'ON' : 'OPTIONAL',
      ...(arm === 'E'
        ? { autoVerifiedAttributes: ['email'] }
        : {
            policies: {
              signInPolicy: {
                allowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'],
              },
            },
          }),
    });
    preflightLivePolicyPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'PreflightOffPoolId', { value: preflightOffPool.ref });
    new cdk.CfnOutput(this, 'PreflightSignInPoolId', { value: preflightSignInPool.ref });
    new cdk.CfnOutput(this, 'PreflightOptionalEmailOtpPoolId', {
      value: preflightOptionalEmailOtpPool.ref,
    });
    new cdk.CfnOutput(this, 'PreflightWebAuthnPoolId', { value: preflightWebAuthnPool.ref });
    new cdk.CfnOutput(this, 'PreflightWebAuthnOnPoolId', { value: preflightWebAuthnOnPool.ref });
    new cdk.CfnOutput(this, 'PreflightWebAuthnSinglePoolId', {
      value: preflightWebAuthnSinglePool.ref,
    });
    new cdk.CfnOutput(this, 'PreflightLivePolicyPoolId', { value: preflightLivePolicyPool.ref });

    cdk.Tags.of(this).add('Project', 'cdkd');
    cdk.Tags.of(this).add('Example', 'cognito');
  }
}
