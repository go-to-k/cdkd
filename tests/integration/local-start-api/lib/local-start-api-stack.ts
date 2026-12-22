import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2_integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as apigwv2_authorizers from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as lambda from 'aws-cdk-lib/aws-lambda';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Set on every function: the default X86_64 is emulated on arm64 hosts, where the Go RIE in the
 * base image segfaults.
 */
const HOST_ARCHITECTURE =
  process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64;

export class LocalStartApiStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const itemsHandler = new lambda.Function(this, 'ItemsHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-items')),
      timeout: cdk.Duration.seconds(10),
    });

    const httpApi = new apigwv2.HttpApi(this, 'MyHttpApi', {
      corsPreflight: {
        allowOrigins: ['*'],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.OPTIONS,
        ],
        allowHeaders: ['Content-Type', 'X-Demo-Header'],
        maxAge: cdk.Duration.seconds(300),
      },
    });
    const itemsIntegration = new apigwv2_integrations.HttpLambdaIntegration(
      'ItemsIntegration',
      itemsHandler
    );
    httpApi.addRoutes({
      path: '/items',
      methods: [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.POST],
      integration: itemsIntegration,
    });
    httpApi.addRoutes({
      path: '/items/{id}',
      methods: [apigwv2.HttpMethod.GET],
      integration: itemsIntegration,
    });

    const authorizerHandler = new lambda.Function(this, 'AuthorizerHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-authorizer')),
      timeout: cdk.Duration.seconds(10),
    });
    const protectedHandler = new lambda.Function(this, 'ProtectedHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-protected')),
      timeout: cdk.Duration.seconds(10),
    });
    const authorizer = new apigwv2_authorizers.HttpLambdaAuthorizer(
      'IntegLambdaAuthorizer',
      authorizerHandler,
      {
        authorizerName: 'IntegAuth',
        identitySource: ['$request.header.Authorization'],
        responseTypes: [apigwv2_authorizers.HttpLambdaResponseType.IAM],
        resultsCacheTtl: cdk.Duration.seconds(0),
      }
    );
    httpApi.addRoutes({
      path: '/protected',
      methods: [apigwv2.HttpMethod.GET],
      integration: new apigwv2_integrations.HttpLambdaIntegration(
        'ProtectedIntegration',
        protectedHandler
      ),
      authorizer,
    });

    const restHandler = new lambda.Function(this, 'RestHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-rest')),
      timeout: cdk.Duration.seconds(10),
    });
    const restApi = new apigw.RestApi(this, 'MyRestApi', {
      deployOptions: {
        stageName: 'prod',
        variables: { STAGE: 'prod', LOG_LEVEL: 'info' },
      },
      defaultCorsPreflightOptions: {
        allowOrigins: apigw.Cors.ALL_ORIGINS,
        allowMethods: ['GET', 'POST', 'OPTIONS'],
        allowHeaders: ['Content-Type', 'X-Demo-Header'],
      },
    });
    const v1 = restApi.root.addResource('v1');
    const proxy = v1.addResource('{proxy+}');
    proxy.addMethod('ANY', new apigw.LambdaIntegration(restHandler, { proxy: true }));

    // A non-Lambda `AWS` integration on purpose: it yields the deferred 501, whereas HTTP_PROXY is
    // supported.
    const unsupported = v1.addResource('unsupported');
    const unsupportedMethod = unsupported.addMethod('GET');
    (unsupportedMethod.node.defaultChild as apigw.CfnMethod).addPropertyOverride('Integration', {
      Type: 'AWS',
      IntegrationHttpMethod: 'GET',
      Uri: {
        'Fn::Join': [
          ':',
          ['arn', 'aws', 'apigateway', { Ref: 'AWS::Region' }, 's3', 'path/example-bucket/key'],
        ],
      },
    });

    const crossStackAuthHandler = new lambda.Function(this, 'CrossStackAuthFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-authorizer')),
      timeout: cdk.Duration.seconds(10),
    });
    const crossStackAuth = new apigw.RequestAuthorizer(this, 'CrossStackAuth', {
      handler: crossStackAuthHandler,
      identitySources: [apigw.IdentitySource.header('Authorization')],
      resultsCacheTtl: cdk.Duration.seconds(0),
    });
    // Deliberately unresolvable locally: boot must continue and the route must answer a deferred
    // 501.
    (crossStackAuth.node.defaultChild as apigw.CfnAuthorizer).addPropertyOverride(
      'AuthorizerUri',
      { 'Fn::Sub': '${ImportedAuthFn.Arn}' }
    );
    const crossStackAuthRoute = v1.addResource('cross-stack-auth');
    crossStackAuthRoute.addMethod(
      'GET',
      new apigw.LambdaIntegration(restHandler, { proxy: true }),
      { authorizer: crossStackAuth, authorizationType: apigw.AuthorizationType.CUSTOM }
    );

    const sqsSendIntegration = new apigwv2.CfnIntegration(this, 'SqsSendInteg', {
      apiId: httpApi.apiId,
      integrationType: 'AWS_PROXY',
      integrationSubtype: 'SQS-SendMessage',
      payloadFormatVersion: '1.0',
      credentialsArn: 'arn:aws:iam::123456789012:role/fixture-sqs-role',
      requestParameters: {
        QueueUrl: '$request.querystring.url',
        MessageBody: '$request.body.message',
      },
    });
    new apigwv2.CfnRoute(this, 'SqsSendRoute', {
      apiId: httpApi.apiId,
      routeKey: 'POST /sqs',
      target: cdk.Fn.join('/', ['integrations', sqsSendIntegration.ref]),
    });

    const eventBridgeIntegration = new apigwv2.CfnIntegration(this, 'EventBridgePutInteg', {
      apiId: httpApi.apiId,
      integrationType: 'AWS_PROXY',
      integrationSubtype: 'EventBridge-PutEvents',
      payloadFormatVersion: '1.0',
      credentialsArn: 'arn:aws:iam::123456789012:role/fixture-events-role',
      requestParameters: {
        Source: 'cdkd.local-start-api.integ',
        DetailType: '$request.querystring.type',
        Detail: '$request.body',
      },
    });
    new apigwv2.CfnRoute(this, 'EventBridgePutRoute', {
      apiId: httpApi.apiId,
      routeKey: 'POST /events',
      target: cdk.Fn.join('/', ['integrations', eventBridgeIntegration.ref]),
    });

    const fakeSubtypeIntegration = new apigwv2.CfnIntegration(this, 'FakeSubtypeInteg', {
      apiId: httpApi.apiId,
      integrationType: 'AWS_PROXY',
      integrationSubtype: 'BogusService-NotASubtype',
      payloadFormatVersion: '1.0',
      credentialsArn: 'arn:aws:iam::123456789012:role/fixture-bogus-role',
      requestParameters: { Param: 'foo' },
    });
    new apigwv2.CfnRoute(this, 'FakeSubtypeRoute', {
      apiId: httpApi.apiId,
      routeKey: 'POST /unknown-subtype',
      target: cdk.Fn.join('/', ['integrations', fakeSubtypeIntegration.ref]),
    });

    const sqsSendProtectedIntegration = new apigwv2.CfnIntegration(
      this,
      'SqsSendProtectedInteg',
      {
        apiId: httpApi.apiId,
        integrationType: 'AWS_PROXY',
        integrationSubtype: 'SQS-SendMessage',
        payloadFormatVersion: '1.0',
        credentialsArn: 'arn:aws:iam::123456789012:role/fixture-sqs-protected-role',
        requestParameters: {
          QueueUrl: '$request.querystring.url',
          MessageBody: '$request.body.message',
          MessageAttributes: cdk.Fn.sub(
            JSON.stringify({
              caller: {
                DataType: 'String',
                StringValue: '${context.authorizer.principalId}',
              },
            })
          ),
        },
      }
    );
    new apigwv2.CfnRoute(this, 'SqsSendProtectedRoute', {
      apiId: httpApi.apiId,
      routeKey: 'POST /protected-sqs',
      target: cdk.Fn.join('/', ['integrations', sqsSendProtectedIntegration.ref]),
      authorizationType: 'CUSTOM',
      authorizerId: authorizer.authorizerId,
    });

    const urlHandler = new lambda.Function(this, 'UrlHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-url')),
      timeout: cdk.Duration.seconds(10),
    });
    urlHandler.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    const streamUrlHandler = new lambda.Function(this, 'StreamUrlHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: HOST_ARCHITECTURE,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-stream-url')),
      timeout: cdk.Duration.seconds(30),
    });
    streamUrlHandler.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });

    const streamUrlSetContentTypeHandler = new lambda.Function(
      this,
      'StreamUrlSetContentTypeHandler',
      {
        runtime: lambda.Runtime.NODEJS_20_X,
        architecture: HOST_ARCHITECTURE,
        handler: 'index.handler',
        code: lambda.Code.fromAsset(
          path.join(__dirname, '../lambda-stream-url-set-content-type')
        ),
        timeout: cdk.Duration.seconds(30),
      }
    );
    streamUrlSetContentTypeHandler.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });
  }
}
