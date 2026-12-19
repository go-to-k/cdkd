import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';

/**
 * Cognito example stack
 *
 * Demonstrates:
 * - AWS::Cognito::UserPool
 * - AWS::Cognito::UserPoolDomain
 * - AWS::Cognito::UserPool #609 backfill properties (UserPoolTier / EnabledMfas
 *   / EmailAuthenticationMessage+Subject / WebAuthnRelyingPartyID+UserVerification)
 * - AWS::Cognito::UserPool passkey-only shape (#1920): WebAuthn with no MFA
 *   factor and no MfaConfiguration, which must land as MfaConfiguration OFF
 * - AWS::Cognito::UserPool MFA update transitions (#1925), under
 *   CDKD_TEST_UPDATE=true: enabling MFA on an existing pool (the UpdateUserPool
 *   gate) and dropping an undeclared MfaConfiguration back to OFF (the
 *   announced downgrade)
 * - AWS::Cognito::UserPool Policies sub-key removal (#1979), under
 *   CDKD_TEST_UPDATE=true: removing Policies.SignInPolicy from the template is
 *   inexpressible on the wire and a CloudFormation-measured no-op, so the
 *   deploy must succeed, retain the live value, and ANNOUNCE the removal
 * - AWS::Cognito::UserPool KeyConfiguration + IssuerConfiguration (#2762), on
 *   the SDK route: declared on create, added in place, and removed under
 *   CDKD_TEST_UPDATE=true
 */
export class CognitoStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // User Pool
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
      // Passwordless sign-in policy (issue #1380): synthesizes
      // Policies.SignInPolicy.AllowedFirstAuthFactors, which the provider
      // silently dropped on create/update before the fix. EMAIL_OTP as a
      // FIRST auth factor works with the default Cognito email sender
      // (unlike EMAIL_OTP as MFA, which needs SES — see the BackfillUserPool
      // note below). Requires the ESSENTIALS tier, so it is set explicitly.
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      signInPolicy: {
        allowedFirstAuthFactors: { password: true, emailOtp: true },
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // UserPool Domain (hosted UI)
    userPool.addDomain('Domain', {
      cognitoDomain: {
        domainPrefix: `cdkd-test-${this.account}`,
      },
    });

    // L1 UserPool exercising the issue #609 backfill properties. Uses
    // CfnUserPool (not the L2 UserPool) so each backfill property is set
    // explicitly and the integ can assert the exact SDK-path wire shape. None
    // of this template's top-level properties are SDK-unwired, so cdkd routes
    // the pool through the SDK CognitoUserPoolProvider (not the CC-API
    // fallback) — the path the backfill code lives on.
    //
    // Properties exercised:
    // - UserPoolTier         (CreateUserPool direct)
    // - EnabledMfas          (SetUserPoolMfaConfig: SOFTWARE_TOKEN_MFA)
    // - WebAuthnRelyingPartyID / WebAuthnUserVerification
    //                        (SetUserPoolMfaConfig.WebAuthnConfiguration)
    //
    // WebAuthn passkeys + EnabledMfas require the ESSENTIALS tier (or higher),
    // so UserPoolTier must be set. MfaConfiguration must be ON/OPTIONAL for the
    // SetUserPoolMfaConfig factor enablement to be accepted. cdkd issues
    // CreateUserPool WITHOUT MfaConfiguration here (AWS would reject ON/OPTIONAL
    // before a factor is enabled) and SetUserPoolMfaConfig sets it + the factor
    // together — the order CloudFormation/CDK use.
    //
    // NOTE: EMAIL_OTP + EmailAuthenticationMessage/Subject are intentionally
    // NOT exercised here. AWS rejects EmailMfaConfiguration unless the pool's
    // EmailConfiguration uses a real SES sender (EmailSendingAccount=DEVELOPER
    // with a verified SES identity) — the default COGNITO_DEFAULT sender is
    // refused. Verifying an SES identity is an async / manual prerequisite a
    // portable automated integ cannot set up, so EMAIL_OTP / EmailAuthentication*
    // stay unit-test-only (the provider wiring is correct + exercised by the
    // unit suite; a real-AWS assertion would need an SES-configured account).
    const backfillPool = new cognito.CfnUserPool(this, 'BackfillUserPool', {
      userPoolName: `cdkd-test-backfill-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      // Deliberately ON, not OPTIONAL: OPTIONAL is exactly what the no-value
      // default produces for a pool with a factor, so an OPTIONAL here could
      // not distinguish "the template's explicit value was threaded through"
      // from "the default fired". ON is reachable only by threading.
      mfaConfiguration: 'ON',
      enabledMfas: ['SOFTWARE_TOKEN_MFA'],
      webAuthnRelyingPartyId: 'auth.cdkd.example.com',
      webAuthnUserVerification: 'preferred',
    });
    backfillPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Passkey-only pool (issue #1920). WebAuthn is configured as the FIRST
    // auth factor with NO MFA factor and — the load-bearing part — NO
    // MfaConfiguration property at all. CloudFormation defaults that to OFF,
    // but cdkd used to default the post-create SetUserPoolMfaConfig call to
    // OPTIONAL, and AWS rejects OPTIONAL when no real MFA factor is enabled
    // ("Invalid MFA Configuration given. SMS MFA, Email MFA, or Software Token
    // MFA must be enabled."), which failed the create and then rolled the pool
    // back via the post-create atomicity path.
    //
    // DO NOT set mfaConfiguration on this pool: its ABSENCE is the input under
    // test. Setting it would make the arm vacuous — the explicit value would
    // be threaded through and the defaulting branch never exercised.
    const passkeyOnlyPool = new cognito.CfnUserPool(this, 'PasskeyOnlyUserPool', {
      userPoolName: `cdkd-test-passkey-only-${cdk.Aws.ACCOUNT_ID}`,
      // WebAuthn passkeys require the ESSENTIALS tier (or higher).
      userPoolTier: 'ESSENTIALS',
      webAuthnRelyingPartyId: 'passkey.cdkd.example.com',
      webAuthnUserVerification: 'required',
    });
    passkeyOnlyPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // The OPTIONAL half of the same defaulting rule (issue #1920). A real MFA
    // factor with NO MfaConfiguration must still land as OPTIONAL -- otherwise
    // the fix's own failure mode is the dangerous one: a pool that declared a
    // factor would deploy with MFA switched OFF. As with the passkey pool, the
    // ABSENCE of mfaConfiguration is the input under test -- do not add one.
    const factorDefaultPool = new cognito.CfnUserPool(this, 'FactorDefaultUserPool', {
      userPoolName: `cdkd-test-factor-default-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      enabledMfas: ['SOFTWARE_TOKEN_MFA'],
    });
    factorDefaultPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // ---------------------------------------------------------------------
    // CDKD_TEST_UPDATE arms (issue #1925). Both pools below CHANGE shape
    // between the base deploy and the update deploy; that transition is the
    // subject under test, so neither arm may be made to look like the other.
    // ---------------------------------------------------------------------
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    // Item 1 -- the enable-MFA-on-update transition.
    //
    // Base arm: NO MfaConfiguration and NO EnabledMfas, so the pool is created
    // with MFA genuinely off and `hasMfaConfigProps` is false (no
    // SetUserPoolMfaConfig call happens at all).
    // Update arm: MfaConfiguration + a real factor arrive together.
    //
    // Before the fix, `update()` forwarded MfaConfiguration to UpdateUserPool
    // unconditionally. That call runs BEFORE the SetUserPoolMfaConfig that
    // enables the factor, so AWS sees "MFA required/optional" on a pool with no
    // factor enabled -- the rejection the create path has always gated against.
    // The fix applies the same `!hasMfaConfigProps` gate on update, so
    // MfaConfiguration travels on SetUserPoolMfaConfig together with the factor.
    //
    // ON, not OPTIONAL, on the update arm: OPTIONAL is exactly what the
    // no-value default produces for a pool that declares a factor, so an
    // OPTIONAL assertion could not tell a threaded explicit value from a fired
    // default. ON is reachable only by threading, and it triggers the same
    // pre-fix UpdateUserPool rejection. Same argument as BackfillUserPool above.
    const mfaTransitionPool = new cognito.CfnUserPool(this, 'MfaTransitionUserPool', {
      userPoolName: `cdkd-test-mfa-transition-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      ...(isUpdate
        ? { mfaConfiguration: 'ON', enabledMfas: ['SOFTWARE_TOKEN_MFA'] }
        : {}),
    });
    mfaTransitionPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Item 3 -- the undeclared downgrade to OFF is ANNOUNCED, not silent.
    //
    // Base arm: MFA really on (OPTIONAL + SOFTWARE_TOKEN_MFA) alongside a
    // WebAuthn config.
    // Update arm: MfaConfiguration and EnabledMfas both REMOVED, leaving only
    // the WebAuthn config.
    //
    // WebAuthn is not an MFA factor, so on the update arm `hasMfaConfigProps`
    // is still true (SetUserPoolMfaConfig runs) while the resolved
    // MfaConfiguration defaults to OFF -- and because that call is a full
    // replace, the live OPTIONAL is overwritten and the factor is dropped. That
    // is template-is-truth / CloudFormation parity and is deliberately NOT
    // changed; what the fix adds is a warning naming the live value it is about
    // to turn off. The WebAuthn config must stay on BOTH arms: it is what keeps
    // the update routed through SetUserPoolMfaConfig at all, and dropping it
    // would make the arm vacuous.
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

    // go-to-k/cdkd#8646 -- an email-OTP message / subject WITHOUT the EMAIL_OTP
    // factor is ignored, as CloudFormation ignores it (measured: CREATE_COMPLETE,
    // MFA as declared, no EmailMfaConfiguration). cdkd used to send the block
    // on its own, which AWS refuses on this COGNITO_DEFAULT sender, failing the
    // create. EMAIL_OTP as a first auth factor is the sign-in shape the issue
    // was found with. Base arm: no MFA (stays OFF). Update arm: OPTIONAL +
    // software token, the message kept (still no email block).
    const emailOtpMessagePool = new cognito.CfnUserPool(this, 'EmailOtpMessageUserPool', {
      userPoolName: `cdkd-test-email-otp-message-${cdk.Aws.ACCOUNT_ID}`,
      userPoolTier: 'ESSENTIALS',
      policies: { signInPolicy: { allowedFirstAuthFactors: ['PASSWORD', 'EMAIL_OTP'] } },
      emailAuthenticationMessage: 'Your cdkd code is {####}',
      emailAuthenticationSubject: 'cdkd code',
      ...(isUpdate ? { mfaConfiguration: 'OPTIONAL', enabledMfas: ['SOFTWARE_TOKEN_MFA'] } : {}),
    });
    emailOtpMessagePool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Issue #1979 -- a removed Policies sub-key is an ANNOUNCED no-op, not a
    // silent one and not a reset.
    //
    // Base arm: both Policies sub-keys declared with NON-default values
    // (MinimumLength 12 vs the default 8; EMAIL_OTP beside the default
    // PASSWORD), so retention and reset read differently on every asserted
    // member.
    // Update arm: the SignInPolicy sub-key is REMOVED (PasswordPolicy stays,
    // byte-identical) and autoVerifiedAttributes is ADDED as the companion
    // change -- the same control the #1968 measurement used -- proving the
    // UpdateUserPool call actually fired, so "the sign-in policy is unchanged"
    // cannot pass vacuously when no call went out at all.
    //
    // The wire cannot express the removal (UpdateUserPool preserves an omitted
    // sub-key -- measured, issue #1968) and CloudFormation is the same no-op on
    // the identical edit (measured, issue #1979), so the assertions are: the
    // deploy SUCCEEDS, the live sign-in policy is RETAINED, and the deploy
    // output ANNOUNCES the inexpressible removal naming the sub-key.
    const policyRemovalPool = new cognito.CfnUserPool(this, 'PolicyRemovalUserPool', {
      userPoolName: `cdkd-test-policy-removal-${cdk.Aws.ACCOUNT_ID}`,
      // SignInPolicy.AllowedFirstAuthFactors needs the ESSENTIALS tier.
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

    // Issue #2762 -- KeyConfiguration and IssuerConfiguration on the SDK route.
    //
    // Cognito needs both services on the key policy: a create or an update is
    // refused until cognito-idp AND identitystore can use the key (measured
    // 2026-11-01: the five actions below are the set AWS names, and both
    // services accept the aws:SourceAccount condition).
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
    // cdk.Tags reaches the key, so verify.sh can sweep it: `state destroy` only
    // drops cdkd's record.
    cdk.Tags.of(poolKey).add('cdkd-cognito-integ', this.stackName);
    const customerManagedKey = {
      KeyType: 'CUSTOMER_MANAGED_KEY',
      KmsKeyArn: poolKey.keyArn,
    };

    // Base arm: both blocks declared with NON-default values, so create-time
    // forwarding and the AWS defaults read differently.
    // Update arm: both REMOVED. UpdateUserPool and CloudFormation reset the key
    // to AWS_OWNED_KEY and keep the UPDATED issuer (measured 2026-11-01), and
    // cdkd announces the kept issuer. The pool id must not change.
    const keyIssuerPool = new cognito.CfnUserPool(this, 'KeyIssuerUserPool', {
      userPoolName: `cdkd-test-key-issuer-${cdk.Aws.ACCOUNT_ID}`,
    });
    keyIssuerPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (!isUpdate) {
      keyIssuerPool.addPropertyOverride('KeyConfiguration', customerManagedKey);
      keyIssuerPool.addPropertyOverride('IssuerConfiguration', { Type: 'UPDATED' });
    }

    // The inverse: created with neither, both ADDED in place by the update.
    const keyIssuerAddPool = new cognito.CfnUserPool(this, 'KeyIssuerAddUserPool', {
      userPoolName: `cdkd-test-key-issuer-add-${cdk.Aws.ACCOUNT_ID}`,
    });
    keyIssuerAddPool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (isUpdate) {
      keyIssuerAddPool.addPropertyOverride('KeyConfiguration', customerManagedKey);
      keyIssuerAddPool.addPropertyOverride('IssuerConfiguration', { Type: 'UPDATED' });
    }

    // Outputs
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
