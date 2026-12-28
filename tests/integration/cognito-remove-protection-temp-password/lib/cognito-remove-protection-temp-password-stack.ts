import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';

/** covers: AWS::Cognito::UserPool */
export class CognitoRemoveProtectionTempPasswordStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const pool = new cognito.UserPool(this, 'Pool', {
      userPoolName: `${id}-pool`,
      signInAliases: { email: true },
      autoVerify: { email: true },
      keepOriginal: { email: true },
      selfSignUpEnabled: false,
      passwordPolicy: { minLength: 12, tempPasswordValidity: cdk.Duration.days(3) },
      deviceTracking: { challengeRequiredOnNewDevice: true, deviceOnlyRememberedOnUserPrompt: true },
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cdk.CfnOutput(this, 'UserPoolId', { value: pool.userPoolId });
  }
}

/** A pool set up with only the deprecated validity member; an update moves it to the current one and fails. */
export class CognitoValidityRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const failing = process.env.CDKD_TEST_UPDATE === 'true';

    const pool = new cognito.CfnUserPool(this, 'Pool', {
      userPoolName: `${id}-pool`,
      ...(failing
        ? {
            policies: {
              passwordPolicy: {
                minimumLength: 12,
                requireLowercase: true,
                requireNumbers: true,
                requireSymbols: true,
                requireUppercase: true,
                temporaryPasswordValidityDays: 10,
              },
            },
          }
        : { adminCreateUserConfig: { unusedAccountValidityDays: 3 } }),
    });
    if (failing) {
      const refused = new cdk.CfnResource(this, 'Refused', {
        type: 'AWS::SQS::Queue',
        properties: { MessageRetentionPeriod: 1 },
      });
      refused.addDependency(pool);
    }
  }
}
