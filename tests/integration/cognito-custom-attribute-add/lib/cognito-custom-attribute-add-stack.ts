import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';

export class CognitoCustomAttributeAddStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const addAttr = process.env.CDKD_TEST_UPDATE === 'true';
    const usernameChange = process.env.CDKD_TEST_USERNAME_CHANGE === 'true';
    const mfaStep = process.env.CDKD_TEST_MFA;

    const customAttributes: Record<string, cognito.ICustomAttribute> = {
      tenantId: new cognito.StringAttribute({ minLen: 1, maxLen: 64, mutable: true }),
      level: new cognito.NumberAttribute({ min: 0, max: 100, mutable: false }),
    };
    if (addAttr) {
      customAttributes['region'] = new cognito.StringAttribute({ mutable: true });
    }

    const pool = new cognito.UserPool(this, 'Pool', {
      userPoolName: addAttr ? 'cdkd-cognito-attr-add-test-renamed' : 'cdkd-cognito-attr-add-test',
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      customAttributes,
      ...(usernameChange ? { signInCaseSensitive: false } : {}),
      ...(addAttr
        ? mfaStep === 'optional'
          ? { mfa: cognito.Mfa.OPTIONAL, mfaSecondFactor: { sms: false, otp: true } }
          : mfaStep === 'off'
            ? { mfa: cognito.Mfa.OFF }
            : mfaStep === 'off-sms'
              ? { mfa: cognito.Mfa.OFF, enableSmsRole: true }
              : {}
        : {
            mfa: cognito.Mfa.OPTIONAL,
            mfaSecondFactor: { sms: false, otp: true },
            accountRecovery: cognito.AccountRecovery.NONE,
          }),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    if (addAttr) {
      // The L2 always synthesizes AccountRecoverySetting, so remove it by hand.
      (pool.node.defaultChild as cognito.CfnUserPool).addPropertyDeletionOverride(
        'AccountRecoverySetting'
      );
    } else {
      cdk.Tags.of(pool).add('cdkd-1160-removed', 'phase1');
    }
  }
}
