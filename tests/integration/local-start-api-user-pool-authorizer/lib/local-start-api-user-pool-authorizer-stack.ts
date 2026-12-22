import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as lambda from 'aws-cdk-lib/aws-lambda';

// Use the host architecture: the X86_64 default runs emulated on arm64, which faults the Go RIE.
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

const HANDLER = `
exports.handler = async (event) => {
  // HTTP API nests the claims under jwt; a REST v1 Cognito authorizer does not.
  const authorizer = event.requestContext.authorizer || {};
  const claims = (authorizer.jwt && authorizer.jwt.claims) || authorizer.claims || {};
  return {
    statusCode: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sub: claims.sub, aud: claims.aud, clientIdEnv: process.env.CLIENT_ID }),
  };
};
`;

/**
 * Client B is deliberately not given to the authorizer, so its token must be refused once the
 * audience resolves.
 * covers: AWS::Cognito::UserPool
 * covers: AWS::Cognito::UserPoolClient
 * covers: AWS::ApiGatewayV2::Api
 * covers: AWS::ApiGatewayV2::Authorizer
 * covers: AWS::ApiGateway::RestApi
 * covers: AWS::ApiGateway::Authorizer
 * covers: AWS::ApiGateway::Method
 */
export class LocalStartApiUserPoolAuthorizerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const pool = new cognito.UserPool(this, 'Pool', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const clientA = pool.addClient('ClientA', { authFlows: { adminUserPassword: true } });
    const clientB = pool.addClient('ClientB', { authFlows: { adminUserPassword: true } });

    const fn = new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromInline(HANDLER),
      timeout: cdk.Duration.seconds(10),
      environment: { CLIENT_ID: clientA.userPoolClientId },
    });

    const api = new apigwv2.HttpApi(this, 'Api');
    api.addRoutes({
      path: '/secure',
      methods: [apigwv2.HttpMethod.GET],
      integration: new HttpLambdaIntegration('SecureIntegration', fn),
      authorizer: new HttpUserPoolAuthorizer('Auth', pool, { userPoolClients: [clientA] }),
    });

    const restApi = new apigw.RestApi(this, 'RestApi', {
      deployOptions: { stageName: 'prod' },
      // No account-level CloudWatch role: CDK retains it on destroy.
      cloudWatchRole: false,
    });
    restApi.root.addResource('rest-secure').addMethod('GET', new apigw.LambdaIntegration(fn), {
      authorizer: new apigw.CognitoUserPoolsAuthorizer(this, 'RestAuth', {
        cognitoUserPools: [pool],
      }),
      authorizationType: apigw.AuthorizationType.COGNITO,
      apiKeyRequired: true,
    });

    new cdk.CfnOutput(this, 'PoolId', { value: pool.userPoolId });
    new cdk.CfnOutput(this, 'ClientAId', { value: clientA.userPoolClientId });
    new cdk.CfnOutput(this, 'ClientBId', { value: clientB.userPoolClientId });
  }
}
