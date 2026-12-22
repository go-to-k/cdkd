// covers: AWS::ApiGatewayV2::Api
// covers: AWS::ApiGatewayV2::Integration
// covers: AWS::ApiGatewayV2::Route
// covers: AWS::ApiGatewayV2::Stage
// covers: AWS::Lambda::Function
// covers: AWS::IAM::Role
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as path from 'node:path';

/** Use the host architecture: the default X86_64 runs emulated on an arm64 host. */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class LocalStartApiWebSocketStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const connectFn = new lambda.Function(this, 'ConnectFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'lambda-connect')),
    });
    const disconnectFn = new lambda.Function(this, 'DisconnectFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'lambda-disconnect')),
    });
    const defaultFn = new lambda.Function(this, 'DefaultFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'lambda-default')),
    });
    const sendFn = new lambda.Function(this, 'SendFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'lambda-send')),
    });
    const broadcastFn = new lambda.Function(this, 'BroadcastFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'lambda-broadcast')),
    });

    const api = new apigwv2.CfnApi(this, 'WsApi', {
      name: 'WsApi',
      protocolType: 'WEBSOCKET',
      routeSelectionExpression: '$request.body.action',
    });

    const region = cdk.Stack.of(this).region;
    function makeIntegration(scope: Construct, id: string, fn: lambda.Function): apigwv2.CfnIntegration {
      return new apigwv2.CfnIntegration(scope, id, {
        apiId: api.ref,
        integrationType: 'AWS_PROXY',
        integrationUri: cdk.Fn.join('', [
          `arn:aws:apigateway:${region}:lambda:path/2015-03-31/functions/`,
          fn.functionArn,
          '/invocations',
        ]),
      });
    }
    const integConnect = makeIntegration(this, 'IntegConnect', connectFn);
    const integDisconnect = makeIntegration(this, 'IntegDisconnect', disconnectFn);
    const integDefault = makeIntegration(this, 'IntegDefault', defaultFn);
    const integSend = makeIntegration(this, 'IntegSend', sendFn);
    const integBroadcast = makeIntegration(this, 'IntegBroadcast', broadcastFn);

    new apigwv2.CfnRoute(this, 'ConnectRoute', {
      apiId: api.ref,
      routeKey: '$connect',
      target: cdk.Fn.join('', ['integrations/', integConnect.ref]),
    });
    new apigwv2.CfnRoute(this, 'DisconnectRoute', {
      apiId: api.ref,
      routeKey: '$disconnect',
      target: cdk.Fn.join('', ['integrations/', integDisconnect.ref]),
    });
    new apigwv2.CfnRoute(this, 'DefaultRoute', {
      apiId: api.ref,
      routeKey: '$default',
      target: cdk.Fn.join('', ['integrations/', integDefault.ref]),
    });
    new apigwv2.CfnRoute(this, 'SendMessageRoute', {
      apiId: api.ref,
      routeKey: 'sendMessage',
      target: cdk.Fn.join('', ['integrations/', integSend.ref]),
    });
    new apigwv2.CfnRoute(this, 'BroadcastRoute', {
      apiId: api.ref,
      routeKey: 'broadcast',
      target: cdk.Fn.join('', ['integrations/', integBroadcast.ref]),
    });

    new apigwv2.CfnStage(this, 'ProdStage', {
      apiId: api.ref,
      stageName: 'prod',
      autoDeploy: true,
    });
  }
}
