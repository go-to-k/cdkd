import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as apigatewayv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as iam from 'aws-cdk-lib/aws-iam';
export class ServerlessApiStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('Project', 'cdkd');
    cdk.Tags.of(this).add('Example', 'serverless-api');

    const table = new dynamodb.Table(this, 'ItemsTable', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const topic = new sns.Topic(this, 'NotificationTopic', {
      displayName: 'Serverless API Notifications',
    });

    const fn = new lambda.Function(this, 'ApiHandler', {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromInline(
        `
import json
import os

def handler(event, context):
    table_name = os.environ.get('TABLE_NAME', 'unknown')
    topic_arn = os.environ.get('TOPIC_ARN', 'unknown')
    return {
        'statusCode': 200,
        'headers': {'Content-Type': 'application/json'},
        'body': json.dumps({
            'message': 'Hello from Serverless API!',
            'table': table_name,
            'topic': topic_arn,
        })
    }
      `.trim()
      ),
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(10),
      environment: {
        TABLE_NAME: table.tableName,
        TOPIC_ARN: topic.topicArn,
      },
    });

    table.grantReadWriteData(fn);
    topic.grantPublish(fn);

    new lambda.CfnPermission(this, 'ApiInvokePermission', {
      action: 'lambda:InvokeFunction',
      functionName: fn.functionName,
      principal: 'apigateway.amazonaws.com',
    });

    const userPool = new cognito.UserPool(this, 'ApiUserPool', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const userPoolClient = userPool.addClient('ApiClient');

    const httpApi = new apigatewayv2.CfnApi(this, 'HttpApi', {
      name: 'cdkd-serverless-api',
      protocolType: 'HTTP',
      description: 'Serverless HTTP API for cdkd testing',
      disableExecuteApiEndpoint: false,
      version: 'v1',
      ipAddressType: 'dualstack',
    });

    new apigatewayv2.CfnStage(this, 'DefaultStage', {
      apiId: httpApi.ref,
      stageName: '$default',
      autoDeploy: true,
      stageVariables: {
        env: 'test',
      },
      defaultRouteSettings: {
        detailedMetricsEnabled: true,
        throttlingBurstLimit: 100,
        throttlingRateLimit: 50,
      },
    });

    const integration = new apigatewayv2.CfnIntegration(this, 'LambdaIntegration', {
      apiId: httpApi.ref,
      integrationType: 'AWS_PROXY',
      integrationUri: fn.functionArn,
      payloadFormatVersion: '2.0',
      timeoutInMillis: 15000,
      description: 'Lambda proxy integration for cdkd testing',
      requestParameters: {
        'append:header.x-cdkd-test': "'serverless-api'",
      },
    });

    // One per route, as HttpLambdaIntegration makes them. Lambda takes one policy change of a
    // function at a time, whichever way the function is named.
    for (let i = 0; i < 29; i++) {
      new lambda.CfnPermission(this, `RoutePermission${i}`, {
        action: 'lambda:InvokeFunction',
        functionName: i % 2 === 0 ? fn.functionName : fn.functionArn,
        principal: 'apigateway.amazonaws.com',
        sourceArn: `arn:aws:execute-api:${this.region}:${this.account}:${httpApi.ref}/*/*/route-${i}`,
      });
    }

    const authorizer = new apigatewayv2.CfnAuthorizer(this, 'JwtAuthorizer', {
      apiId: httpApi.ref,
      authorizerType: 'JWT',
      name: 'jwt-authorizer',
      identitySource: ['$request.header.Authorization'],
      jwtConfiguration: {
        audience: [userPoolClient.userPoolClientId],
        issuer: `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`,
      },
    });

    new apigatewayv2.CfnRoute(this, 'DefaultRoute', {
      apiId: httpApi.ref,
      routeKey: '$default',
      authorizationType: 'JWT',
      authorizerId: authorizer.ref,
      authorizationScopes: ['email', 'openid'],
      operationName: 'GetDefault',
      target: cdk.Fn.join('/', ['integrations', integration.ref]),
    });

    const requestAuthorizerRole = new iam.Role(this, 'RequestAuthorizerRole', {
      assumedBy: new iam.ServicePrincipal('apigateway.amazonaws.com'),
    });
    requestAuthorizerRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['lambda:InvokeFunction'],
        resources: [fn.functionArn],
      })
    );

    new apigatewayv2.CfnAuthorizer(this, 'RequestAuthorizer', {
      apiId: httpApi.ref,
      authorizerType: 'REQUEST',
      name: 'request-authorizer',
      identitySource: ['$request.header.Authorization'],
      authorizerUri: `arn:aws:apigateway:${this.region}:lambda:path/2015-03-31/functions/${fn.functionArn}/invocations`,
      authorizerPayloadFormatVersion: '2.0',
      enableSimpleResponses: true,
      authorizerResultTtlInSeconds: 300,
      identityValidationExpression: '^Bearer .+$',
      authorizerCredentialsArn: requestAuthorizerRole.roleArn,
    });

    new cdk.CfnOutput(this, 'ApiUrl', {
      value: httpApi.attrApiEndpoint,
      description: 'HTTP API URL',
    });

    new cdk.CfnOutput(this, 'TableName', {
      value: table.tableName,
      description: 'DynamoDB Table name',
    });

    new cdk.CfnOutput(this, 'TopicArn', {
      value: topic.topicArn,
      description: 'SNS Topic ARN',
    });

    new cdk.CfnOutput(this, 'UserPoolId', {
      value: userPool.userPoolId,
      description: 'Cognito UserPool ID',
    });
  }
}
