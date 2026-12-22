import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';

export class CognitoStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const userPool = new cognito.UserPool(this, 'TestUserPool', {
      userPoolName: `cdkd-test-pool-${cdk.Aws.ACCOUNT_ID}`,
      selfSignUpEnabled: true,
      signInAliases: {
        email: true,
      },
      autoVerify: {
        email: true,
      },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
      },
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      signInPolicy: {
        allowedFirstAuthFactors: { password: true, emailOtp: true },
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    userPool.addDomain('Domain', {
      cognitoDomain: {
        domainPrefix: `cdkd-test-${this.account}`,
      },
    });

    // No EMAIL_OTP MFA or EmailAuthentication* here: AWS requires a verified SES sender
    // (EmailSendingAccount=DEVELOPER).
    const backfillPool = new cognito.CfnUserPool(this, 'BackfillUserPool', {
      userPoolName: `cdkd-test-backfill-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      // ON, not OPTIONAL: OPTIONAL is the default with a factor, so it would not prove the
      // explicit value is threaded through.
      mfaConfiguration: 'ON',
      enabledMfas: ['SOFTWARE_TOKEN_MFA'],
      webAuthnRelyingPartyId: 'auth.cdkd.example.com',
      webAuthnUserVerification: 'preferred',
    });
    backfillPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Do not set mfaConfiguration: its absence is the input under test (must land as OFF).
    const passkeyOnlyPool = new cognito.CfnUserPool(this, 'PasskeyOnlyUserPool', {
      userPoolName: `cdkd-test-passkey-only-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      webAuthnRelyingPartyId: 'passkey.cdkd.example.com',
      webAuthnUserVerification: 'required',
    });
    passkeyOnlyPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Do not set mfaConfiguration: a declared factor without it must still land as OPTIONAL.
    const factorDefaultPool = new cognito.CfnUserPool(this, 'FactorDefaultUserPool', {
      userPoolName: `cdkd-test-factor-default-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      enabledMfas: ['SOFTWARE_TOKEN_MFA'],
    });
    factorDefaultPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    // Update arm uses ON: OPTIONAL is the no-value default, so it would not prove the explicit
    // value is threaded through.
    const mfaTransitionPool = new cognito.CfnUserPool(this, 'MfaTransitionUserPool', {
      userPoolName: `cdkd-test-mfa-transition-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      ...(isUpdate
        ? { mfaConfiguration: 'ON', enabledMfas: ['SOFTWARE_TOKEN_MFA'] }
        : {}),
    });
    mfaTransitionPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Keep the WebAuthn config on both arms: it keeps the update routed through
    // SetUserPoolMfaConfig.
    const mfaDowngradePool = new cognito.CfnUserPool(this, 'MfaDowngradeUserPool', {
      userPoolName: `cdkd-test-mfa-downgrade-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      webAuthnRelyingPartyId: 'downgrade.cdkd.example.com',
      webAuthnUserVerification: 'preferred',
      ...(isUpdate
        ? {}
        : { mfaConfiguration: 'OPTIONAL', enabledMfas: ['SOFTWARE_TOKEN_MFA'] }),
    });
    mfaDowngradePool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // The email-OTP message without an EMAIL_OTP MFA factor is intentional: CloudFormation ignores
    // it.
    const emailOtpMessagePool = new cognito.CfnUserPool(this, 'EmailOtpMessageUserPool', {
      userPoolName: `cdkd-test-email-otp-message-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      policies: { signInPolicy: { allowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] } },
      emailAuthenticationMessage: 'Your cdkd code is {####}',
      emailAuthenticationSubject: 'cdkd code',
      ...(isUpdate ? { mfaConfiguration: 'OPTIONAL', enabledMfas: ['SOFTWARE_TOKEN_MFA'] } : {}),
    });
    emailOtpMessagePool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Keep non-default values; the update adds autoVerifiedAttributes to prove UpdateUserPool
    // fired despite the removed sub-key.
    const policyRemovalPool = new cognito.CfnUserPool(this, 'PolicyRemovalUserPool', {
      userPoolName: `cdkd-test-policy-removal-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      policies: {
        passwordPolicy: { minimumLength: 12, requireSymbols: false },
        ...(isUpdate
          ? {}
          : { signInPolicy: { allowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] } }),
      },
      ...(isUpdate ? { autoVerifiedAttributes: ['email'] } : {}),
    });
    policyRemovalPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Cognito refuses create/update unless both cognito-idp and identitystore can use the key.
    const poolKey = new kms.Key(this, 'PoolKey', {
      description: 'cdkd cognito integ: user pool customer-managed key',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });
    poolKey.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [
          new iam.ServicePrincipal('cognito-idp.amazonaws.com'),
          new iam.ServicePrincipal('identitystore.amazonaws.com'),
        ],
        actions: [
          'kms:ReEncrypt*',
          'kms:Encrypt',
          'kms:Decrypt',
          'kms:GenerateDataKeyWithoutPlaintext',
          'kms:DescribeKey',
        ],
        resources: ['*'],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      })
    );
    // verify.sh sweeps the key by this tag, since `state destroy` only drops cdkd's record.
    cdk.Tags.of(poolKey).add('cdkd-cognito-integ', this.stackName);
    const customerManagedKey = {
      KeyType: 'CUSTOMER_MANAGED_KEY',
      KmsKeyArn: poolKey.keyArn,
    };

    const keyIssuerPool = new cognito.CfnUserPool(this, 'KeyIssuerUserPool', {
      userPoolName: `cdkd-test-key-issuer-${cdk.Aws.ACCOUNT_ID}`,
    });
    keyIssuerPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (!isUpdate) {
      keyIssuerPool.addPropertyOverride('KeyConfiguration', customerManagedKey);
      keyIssuerPool.addPropertyOverride('IssuerConfiguration', { Type: 'UPDATED' });
    }

    const keyIssuerAddPool = new cognito.CfnUserPool(this, 'KeyIssuerAddUserPool', {
      userPoolName: `cdkd-test-key-issuer-add-${cdk.Aws.ACCOUNT_ID}`,
    });
    keyIssuerAddPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (isUpdate) {
      keyIssuerAddPool.addPropertyOverride('KeyConfiguration', customerManagedKey);
      keyIssuerAddPool.addPropertyOverride('IssuerConfiguration', { Type: 'UPDATED' });
    }

    new cdk.CfnOutput(this, 'UserPoolId', {
      value: userPool.userPoolId,
    });

    new cdk.CfnOutput(this, 'UserPoolArn', {
      value: userPool.userPoolArn,
    });

    new cdk.CfnOutput(this, 'BackfillUserPoolId', {
      value: backfillPool.ref,
    });

    new cdk.CfnOutput(this, 'PasskeyOnlyUserPoolId', {
      value: passkeyOnlyPool.ref,
    });

    new cdk.CfnOutput(this, 'FactorDefaultUserPoolId', {
      value: factorDefaultPool.ref,
    });

    new cdk.CfnOutput(this, 'MfaTransitionUserPoolId', {
      value: mfaTransitionPool.ref,
    });

    new cdk.CfnOutput(this, 'MfaDowngradeUserPoolId', {
      value: mfaDowngradePool.ref,
    });

    new cdk.CfnOutput(this, 'PolicyRemovalUserPoolId', {
      value: policyRemovalPool.ref,
    });

    cdk.Tags.of(this).add('Project', 'cdkd');
    cdk.Tags.of(this).add('Example', 'cognito');
  }
}
