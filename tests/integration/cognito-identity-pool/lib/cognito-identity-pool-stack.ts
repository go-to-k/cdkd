import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';

export class CognitoIdentityPoolStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: `${this.stackName}-up`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const client = userPool.addClient('Client', {
      userPoolClientName: `${this.stackName}-client`,
      generateSecret: false,
    });

    const idPool = new cognito.CfnIdentityPool(this, 'IdentityPool', {
      identityPoolName: `${this.stackName}_idp`,
      allowUnauthenticatedIdentities: true,
      cognitoIdentityProviders: [
        { clientId: client.userPoolClientId, providerName: userPool.userPoolProviderName },
      ],
    });

    // CDKD_TEST_UPDATE=true goes from a custom mapping to the one Cognito fills in itself (#10040).
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    new cognito.CfnIdentityPoolPrincipalTag(this, 'PrincipalTag', {
      identityPoolId: idPool.ref,
      identityProviderName: userPool.userPoolProviderName,
      useDefaults: isUpdate,
      ...(!isUpdate && { principalTags: { dept: 'custom:dept', n: 'sub' } }),
    });

    new cdk.CfnOutput(this, 'IdentityPoolId', { value: idPool.ref });
  }
}
