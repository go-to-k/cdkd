import * as cdk from 'aws-cdk-lib';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/** `CDKD_TEST_UPDATE=true` changes one create-only property of three types that hold no data. */
export class CognitoClientReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const users = new cognito.UserPool(this, 'Users', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const client = users.addClient('Web', { generateSecret: !update });
    users.addClient('Tokens', { accessTokenValidity: cdk.Duration.minutes(update ? 45 : 30) });
    const identities = new cognito.CfnIdentityPool(this, 'Identities', {
      allowUnauthenticatedIdentities: false,
      cognitoIdentityProviders: [
        { clientId: client.userPoolClientId, providerName: users.userPoolProviderName },
      ],
    });
    const role = new iam.Role(this, 'Authenticated', {
      assumedBy: new iam.WebIdentityPrincipal('cognito-identity.amazonaws.com', {
        StringEquals: { 'cognito-identity.amazonaws.com:aud': identities.ref },
      }),
    });
    new cognito.CfnIdentityPoolRoleAttachment(this, 'Roles', {
      identityPoolId: identities.ref,
      roles: { authenticated: role.roleArn },
      roleMappings: {
        web: {
          identityProvider: `${users.userPoolProviderName}:${client.userPoolClientId}`,
          type: 'Token',
          ambiguousRoleResolution: 'AuthenticatedRole',
        },
      },
    });

    new elasticache.CfnParameterGroup(this, 'CacheParameters', {
      cacheParameterGroupFamily: update ? 'valkey8' : 'redis7',
      description: 'cdkd integ',
    });
    const guardrail = new bedrock.CfnGuardrail(this, 'Guardrail', {
      name: 'cdkd-integ-client-replace',
      blockedInputMessaging: 'blocked',
      blockedOutputsMessaging: 'blocked',
      wordPolicyConfig: { wordsConfig: [{ text: 'cdkd' }] },
    });
    new bedrock.CfnGuardrailVersion(this, 'GuardrailVersion', {
      guardrailIdentifier: guardrail.attrGuardrailId,
      description: update ? 'second' : 'first',
    });
  }
}
