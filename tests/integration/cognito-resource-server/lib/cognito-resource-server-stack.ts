import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';

/**
 * Cloud Control ids are `<userPoolId>|<child>` but CFn `Ref` is `<child>`; the client's scope uses
 * that Ref on purpose.
 */
export class CognitoResourceServerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const pool = new cognito.UserPool(this, 'Pool', {
      userPoolName: `${this.stackName}-pool`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const readScope = new cognito.ResourceServerScope({
      scopeName: 'read',
      scopeDescription: 'read access',
    });
    const resourceServer = pool.addResourceServer('Rs', {
      identifier: 'api',
      scopes: [readScope],
    });

    const client = pool.addClient('Client', {
      userPoolClientName: `${this.stackName}-client`,
      generateSecret: true,
      oAuth: {
        flows: { clientCredentials: true },
        scopes: [cognito.OAuthScope.resourceServer(resourceServer, readScope)],
      },
    });

    new cognito.CfnUserPoolGroup(this, 'Group', {
      userPoolId: pool.userPoolId,
      groupName: `${this.stackName}-admins`,
      precedence: 1,
    });
    pool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: `${this.account}-cdkd-cogrs` },
    });

    new cdk.CfnOutput(this, 'UserPoolId', { value: pool.userPoolId });
    new cdk.CfnOutput(this, 'ClientId', { value: client.userPoolClientId });
  }
}
