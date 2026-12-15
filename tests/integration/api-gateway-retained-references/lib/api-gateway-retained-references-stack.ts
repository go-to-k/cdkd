import * as cdk from 'aws-cdk-lib';
import * as rest from 'aws-cdk-lib/aws-apigateway';
import * as ws from 'aws-cdk-lib/aws-apigatewayv2';
import type { Construct } from 'constructs';

/**
 * On removal, Cloud Control leaves both references live in API Gateway.
 * Destroy must recover both delete dependencies from state (#8328).
 *
 * covers: AWS::ApiGatewayV2::Api
 * covers: AWS::ApiGatewayV2::Integration
 * covers: AWS::ApiGatewayV2::Route
 * covers: AWS::ApiGateway::RestApi
 * covers: AWS::ApiGateway::Deployment
 * covers: AWS::ApiGateway::Stage
 */
export class ApiGatewayRetainedReferencesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const name = `${id}-${process.env.CDKD_TEST_RUN_ID ?? 'standalone'}`;
    const remove = process.env.CDKD_TEST_REMOVAL === 'true';
    const targetsOnly = process.env.CDKD_TEST_TARGETS_ONLY === 'true';
    const websocket = new ws.CfnApi(this, 'WebSocketApi', {
      name: `${name}-ws`,
      protocolType: 'WEBSOCKET',
      disableExecuteApiEndpoint: true,
      routeSelectionExpression: '$request.body.action',
    });
    const integration = new ws.CfnIntegration(this, 'Integration', {
      apiId: websocket.ref,
      integrationType: 'MOCK',
    });
    // A REST deployment needs a method. Import it with the API so only
    // the Stage's DeploymentId contributes a dependency on the deployment.
    const api = new rest.CfnRestApi(this, 'RestApi', {
      disableExecuteApiEndpoint: true,
      body: {
        openapi: '3.0.1',
        info: { title: `${name}-rest`, version: '1' },
        paths: {
          '/': {
            post: {
              responses: { '200': { description: 'OK' } },
              'x-amazon-apigateway-integration': {
                type: 'mock',
                requestTemplates: { 'application/json': '{"statusCode":200}' },
                responses: { default: { statusCode: '200' } },
              },
            },
          },
        },
      },
    });
    const deployment = new rest.CfnDeployment(this, 'Deployment', { restApiId: api.ref });
    // Move the targets to Cloud Control before attaching any users.
    if (targetsOnly) return;
    new ws.CfnRoute(this, 'Route', {
      apiId: websocket.ref,
      routeKey: 'audit',
      target: remove ? undefined : cdk.Fn.join('/', ['integrations', integration.ref]),
    });
    new rest.CfnStage(this, 'Stage', {
      restApiId: api.ref,
      stageName: name,
      deploymentId: remove ? undefined : deployment.ref,
    });
  }
}
