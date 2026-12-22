import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';

/**
 * covers: AWS::ApiGatewayV2::Api
 * covers: AWS::ApiGatewayV2::Stage
 * covers: AWS::CloudFormation::CustomResource
 * covers: AWS::Lambda::Function
 */
export class RedactedDeleteAddressStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const withStage = (process.env.CDKD_TEST_UPDATE ?? '').split(',').includes('redacted-stage');

    const api = new apigwv2.CfnApi(this, 'HttpApi', {
      name: `${id}-api`,
      protocolType: 'HTTP',
    });

    // Non-Delete responses deliberately omit `Status` (simple-handler shape): cdkd re-synthesizes
    // the envelope and must copy `NoEcho` across.
    const handler = new lambda.Function(this, 'EchoHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      code: lambda.Code.fromInline(`
exports.handler = async (event) => {
  console.log('CR event:', JSON.stringify(event));
  if (event.RequestType === 'Delete') {
    return { Status: 'SUCCESS', PhysicalResourceId: event.PhysicalResourceId || 'api-echo' };
  }
  return {
    PhysicalResourceId: 'api-echo',
    Data: { ApiId: (event.ResourceProperties || {}).ApiId },
    NoEcho: true,
  };
};
`),
    });

    const echo = new cdk.CustomResource(this, 'ApiEcho', {
      serviceToken: handler.functionArn,
      resourceType: 'Custom::CdkdApiIdEcho',
      properties: { ApiId: api.ref },
    });

    // allow-mode-gated-drop: every later deploy starts from an orphaned, empty stack, so omitting it drops nothing.
    if (withStage) {
      new apigwv2.CfnStage(this, 'EchoedStage', {
        apiId: echo.getAttString('ApiId'),
        stageName: 'echoed',
      });
    }
  }
}
