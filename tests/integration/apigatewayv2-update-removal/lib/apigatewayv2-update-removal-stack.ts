import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';

/**
 *   covers: AWS::ApiGatewayV2::Api / ::Stage / ::Integration / ::Route /
 *           ::Authorizer, AWS::ApiGateway::ClientCertificate (+ AWS::Lambda::Function for the REQUEST authorizer URI)
 */
export class ApiGatewayV2UpdateRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const subtypeRemoved = process.env.CDKD_TEST_SUBTYPE_REMOVED === 'true';
    const removal = process.env.CDKD_TEST_REMOVAL === 'true' || subtypeRemoved;
    const update = process.env.CDKD_TEST_UPDATE === 'true' || removal;

    const authFn = new lambda.Function(this, 'AuthFn', {
      functionName: `${this.stackName}-authfn`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async () => ({ isAuthorized: true });'
      ),
    });
    const authorizerUri = `arn:aws:apigateway:${this.region}:lambda:path/2015-03-31/functions/${authFn.functionArn}/invocations`;

    const api = new apigwv2.CfnApi(this, 'Api', {
      name: `${this.stackName}-api`,
      protocolType: 'HTTP',
      tags: update ? { k1: 'v1x' } : { k1: 'v1', k2: 'v2' },
      ...(update
        ? {}
        : {
            description: 'before removal',
            corsConfiguration: {
              allowOrigins: ['https://example.com'],
              allowMethods: ['GET'],
            },
            disableExecuteApiEndpoint: true,
            ipAddressType: 'dualstack',
          }),
    });

    const integration = new apigwv2.CfnIntegration(this, 'Integration', {
      apiId: api.ref,
      integrationType: 'HTTP_PROXY',
      integrationMethod: 'GET',
      integrationUri: 'https://example.com',
      payloadFormatVersion: '1.0',
      responseParameters: {
        '404': {
          ResponseParameters: [
            { Destination: 'append:header.x-cdkd-resp', Source: update ? 'updated' : 'before' },
            // UNQUOTED on purpose: a numeric Source is a legal template that cdkd must coerce to a
            // string.
            { Destination: 'overwrite:statuscode', Source: update ? 403 : 404 },
          ],
        },
      },
      ...(update
        ? {}
        : {
            description: 'before removal',
            requestParameters: { 'append:header.x-cdkd': 'y' },
          }),
    });

    const eventsRole = new iam.Role(this, 'EventsRole', {
      roleName: `${this.stackName}-events`,
      assumedBy: new iam.ServicePrincipal('apigateway.amazonaws.com'),
      inlinePolicies: {
        putEvents: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({ actions: ['events:PutEvents'], resources: ['*'] }),
          ],
        }),
      },
    });
    new apigwv2.CfnIntegration(this, 'EventsIntegration', {
      apiId: api.ref,
      integrationType: 'AWS_PROXY',
      ...(subtypeRemoved ? {} : { integrationSubtype: 'EventBridge-PutEvents' }),
      credentialsArn: eventsRole.roleArn,
      payloadFormatVersion: '1.0',
      requestParameters: {
        Source: 'cdkd.integ',
        DetailType: update ? 'updated' : 'before',
        Detail: '$request.body',
      },
      ...(removal ? { description: 'description-only change' } : {}),
    });

    // TlsConfig on a public integration is deliberate (AWS ignores it). Own API: int_id_by_type
    // needs one per type. Values stay strings.
    const flatApi = new apigwv2.CfnApi(this, 'FlatApi', {
      name: `${this.stackName}-flat`,
      protocolType: 'HTTP',
      corsConfiguration: update
        ? { allowOrigins: ['https://example.com'], allowMethods: ['GET'] }
        : {
            allowOrigins: ['https://example.com'],
            allowMethods: ['GET'],
            allowHeaders: ['x-cdkd-a'],
            exposeHeaders: ['x-cdkd-e'],
            maxAge: 300,
          },
    });
    new apigwv2.CfnIntegration(this, 'FlatIntegration', {
      apiId: flatApi.ref,
      integrationType: 'HTTP_PROXY',
      integrationMethod: 'GET',
      integrationUri: 'https://example.com',
      payloadFormatVersion: '1.0',
      tlsConfig: { serverNameToVerify: 'backend.example.com' },
      responseParameters: {
        '404': {
          'append:header.x-cdkd-flat': update ? 'flat-updated' : 'flat-before',
          'overwrite:statuscode': update ? '204' : '200',
        },
      },
    });

    // The route moves to another authorizer of the same kind: only AuthorizerId changes (#9629).
    const [jwtA, jwtB] = ['JwtA', 'JwtB'].map(
      (id) =>
        new apigwv2.CfnAuthorizer(this, id, {
          apiId: flatApi.ref,
          name: `${this.stackName}-${id}`,
          authorizerType: 'JWT',
          identitySource: ['$request.header.Authorization'],
          jwtConfiguration: { audience: [id], issuer: 'https://accounts.google.com' },
        })
    );
    new apigwv2.CfnRoute(this, 'SwitchRoute', {
      apiId: flatApi.ref,
      routeKey: 'GET /switch',
      authorizationType: 'JWT',
      authorizerId: (update ? jwtB : jwtA)!.ref,
    });

    const authorizer = new apigwv2.CfnAuthorizer(this, 'Authorizer', {
      apiId: api.ref,
      name: `${this.stackName}-auth`,
      authorizerType: 'REQUEST',
      authorizerUri,
      identitySource: ['$request.header.Authorization'],
      authorizerPayloadFormatVersion: '1.0',
      ...(update ? {} : { authorizerResultTtlInSeconds: 300 }),
    });

    // AWS allows clearing IdentitySource only with caching off (TTL 0), so this second authorizer
    // carries that removal.
    new apigwv2.CfnAuthorizer(this, 'ClearAuthorizer', {
      apiId: api.ref,
      name: `${this.stackName}-clear-auth`,
      authorizerType: 'REQUEST',
      authorizerUri,
      authorizerPayloadFormatVersion: '2.0',
      authorizerResultTtlInSeconds: 0,
      ...(update ? {} : { identitySource: ['$request.header.Authorization'] }),
    });

    new apigwv2.CfnRoute(this, 'Route', {
      apiId: api.ref,
      routeKey: 'GET /probe',
      target: `integrations/${integration.ref}`,
      authorizationType: 'CUSTOM',
      authorizerId: authorizer.ref,
      ...(update ? {} : { operationName: 'probeOp' }),
    });

    const wsApi = new apigwv2.CfnApi(this, 'WsApi', {
      name: `${this.stackName}-ws`,
      protocolType: 'WEBSOCKET',
      routeSelectionExpression: '$request.body.action',
    });

    new apigwv2.CfnIntegration(this, 'WsMockIntegration', {
      apiId: wsApi.ref,
      integrationType: 'MOCK',
      ...(removal
        ? {}
        : {
            requestTemplates: {
              $default: update ? '{"statusCode":202}' : '{"statusCode":200}',
            },
            templateSelectionExpression: '\\$default',
            passthroughBehavior: update ? 'NEVER' : 'WHEN_NO_MATCH',
            contentHandlingStrategy: update ? 'CONVERT_TO_BINARY' : 'CONVERT_TO_TEXT',
          }),
    });

    // AWS accepts RequestParameters only on `$connect`; the selection expressions belong on a
    // body-carrying route.
    new apigwv2.CfnRoute(this, 'WsConnectRoute', {
      apiId: wsApi.ref,
      routeKey: '$connect',
      ...(removal
        ? {}
        : update
          ? { requestParameters: { 'route.request.header.X-Cdkd': { Required: false } } }
          : {
              apiKeyRequired: true,
              requestParameters: { 'route.request.header.X-Cdkd': { Required: true } },
            }),
    });

    new apigwv2.CfnRoute(this, 'WsDefaultRoute', {
      apiId: wsApi.ref,
      routeKey: '$default',
      ...(removal
        ? {}
        : {
            modelSelectionExpression: update
              ? '$request.body.updatedAction'
              : '$request.body.action',
            routeResponseSelectionExpression: '$default',
          }),
    });

    const wsAccessLogs = new logs.LogGroup(this, 'WsAccessLogs', {
      logGroupName: `/aws/apigatewayv2/${this.stackName}-ws`,
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Leaves one deploy after the stage stops declaring it.
    const wsCert = removal
      ? undefined
      : new apigw.CfnClientCertificate(this, 'WsCert', { description: this.stackName });

    new apigwv2.CfnStage(this, 'WsStage', {
      apiId: wsApi.ref,
      stageName: 'ws',
      ...(wsCert && !update ? { clientCertificateId: wsCert.ref } : {}),
      ...(removal
        ? {}
        : {
            accessLogSettings: {
              destinationArn: wsAccessLogs.logGroupArn,
              format: update
                ? '$context.requestId $context.status $context.routeKey'
                : '$context.requestId $context.status',
            },
          }),
      // PascalCase on purpose: routeSettings is passed through verbatim, so camelCase keys are
      // silently dropped.
      routeSettings: {
        $default: {
          ThrottlingBurstLimit: update ? 20 : 10,
          ThrottlingRateLimit: update ? 15 : 5,
          DetailedMetricsEnabled: true,
        },
        ...(removal ? {} : { $connect: { ThrottlingBurstLimit: 4, ThrottlingRateLimit: 2 } }),
      },
    });

    new apigwv2.CfnStage(this, 'Stage', {
      apiId: api.ref,
      stageName: '$default',
      autoDeploy: true,
      ...(update ? {} : { stageVariables: { foo: 'bar' }, tags: { k1: 'v1', k2: 'v2' } }),
    });

    new cdk.CfnOutput(this, 'ApiId', { value: api.ref });
    new cdk.CfnOutput(this, 'WsApiId', { value: wsApi.ref });
    new cdk.CfnOutput(this, 'AuthorizerId', { value: authorizer.ref });
  }
}
