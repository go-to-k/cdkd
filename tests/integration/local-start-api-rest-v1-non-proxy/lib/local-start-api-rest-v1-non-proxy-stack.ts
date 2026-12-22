import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as lambda from 'aws-cdk-lib/aws-lambda';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class LocalStartApiRestV1NonProxyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const handler = new lambda.Function(this, 'NonProxyHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../lambda-non-proxy')),
      timeout: cdk.Duration.seconds(10),
    });

    const api = new apigw.RestApi(this, 'RestApi', {
      restApiName: 'rest-v1-non-proxy-integ',
    });

    const mock200 = api.root.addResource('mock-200');
    mock200.addMethod(
      'GET',
      new apigw.MockIntegration({
        requestTemplates: {
          'application/json': '{"statusCode": 200}',
        },
        integrationResponses: [
          {
            statusCode: '200',
            responseTemplates: {
              'application/json': '{"source":"mock","statusCode":200}',
            },
          },
        ],
      }),
      {
        methodResponses: [{ statusCode: '200' }],
      }
    );

    const mock404 = api.root.addResource('mock-404');
    mock404.addMethod(
      'GET',
      new apigw.MockIntegration({
        requestTemplates: {
          'application/json': '{"statusCode": 404}',
        },
        integrationResponses: [
          {
            statusCode: '200',
            responseTemplates: {
              'application/json': '{"source":"mock","statusCode":200}',
            },
          },
          {
            statusCode: '404',
            responseTemplates: {
              'application/json': '{"source":"mock","statusCode":404,"error":"not found"}',
            },
          },
        ],
        passthroughBehavior: apigw.PassthroughBehavior.NEVER,
      }),
      {
        methodResponses: [{ statusCode: '200' }, { statusCode: '404' }],
      }
    );

    const httpProxy = api.root.addResource('http-proxy');
    httpProxy.addMethod(
      'GET',
      new apigw.HttpIntegration('https://httpbin.org/get', {
        proxy: true,
        httpMethod: 'GET',
      })
    );

    const awsLambda = api.root.addResource('aws-lambda');
    awsLambda.addMethod(
      'POST',
      new apigw.LambdaIntegration(handler, {
        proxy: false,
        requestTemplates: {
          'application/json':
            '{"action": "$input.path(\'$.action\')", "name": "$input.path(\'$.name\')"}',
        },
        integrationResponses: [
          {
            statusCode: '200',
            responseTemplates: {
              'application/json': '{"data": $input.json("$.greeting")}',
            },
          },
        ],
      }),
      {
        methodResponses: [{ statusCode: '200' }],
      }
    );
  }
}
