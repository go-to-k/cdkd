import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as logs from 'aws-cdk-lib/aws-logs';

const UPDATE = process.env.CDKD_TEST_UPDATE === 'true';
const REPLACE_FN = process.env.CDKD_TEST_REPLACE_FN === 'true';

/**
 * covers: AWS::ApiGateway::RestApi
 * covers: AWS::ApiGateway::Resource
 * covers: AWS::ApiGateway::Method
 * covers: AWS::ApiGateway::Deployment
 * covers: AWS::ApiGateway::Stage
 * covers: AWS::Lambda::Function
 * covers: AWS::Lambda::Permission
 * covers: AWS::Logs::LogGroup
 * covers: AWS::ApiGateway::Account
 */
export class ApigwStageThrottlingStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fn = new lambda.Function(this, 'Handler', {
      // Keep the name under the stack-name prefix so cleanup's log-group sweep covers it.
      ...(REPLACE_FN && { functionName: `${this.stackName}-renamed-handler` }),
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async (e) => ({ statusCode: 200, body: JSON.stringify({ ok: true, path: e.path }) });'
      ),
    });

    const accessLogGroup = new logs.LogGroup(this, 'AccessLogs', {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const api = new apigateway.RestApi(this, 'Api', {
      restApiName: 'cdkd-stage-throttling-api',
      // DESTROY, not CDK's default RETAIN: a retained role collides by name on the next run.
      cloudWatchRole: true,
      cloudWatchRoleRemovalPolicy: cdk.RemovalPolicy.DESTROY,
      deployOptions: {
        stageName: 'test',
        accessLogDestination: new apigateway.LogGroupLogDestination(accessLogGroup),
        accessLogFormat: apigateway.AccessLogFormat.clf(),
        throttlingRateLimit: UPDATE ? 50 : 100,
        throttlingBurstLimit: UPDATE ? 25 : 50,
      },
    });

    api.root.addResource('hello').addMethod('GET', new apigateway.LambdaIntegration(fn));
    if (UPDATE) {
      api.root.addResource('items').addMethod('GET', new apigateway.LambdaIntegration(fn));
    }

    new cdk.CfnOutput(this, 'ApiUrl', { value: api.url });
  }
}
