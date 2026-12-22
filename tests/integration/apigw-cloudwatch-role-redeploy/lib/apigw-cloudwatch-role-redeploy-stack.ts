import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';

/**
 * The role keeps CDK's default RETAIN removal policy on purpose: the retained role is the test.
 * covers: AWS::ApiGateway::RestApi, AWS::ApiGateway::Account, AWS::IAM::Role,
 * AWS::ApiGateway::Method, AWS::ApiGateway::Deployment, AWS::ApiGateway::Stage
 */
export class ApigwCloudWatchRoleRedeployStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const api = new apigateway.RestApi(this, 'Api', {
      cloudWatchRole: true,
      deployOptions: { stageName: 'live' },
    });
    api.root.addMethod(
      'GET',
      new apigateway.MockIntegration({
        integrationResponses: [{ statusCode: '200' }],
        requestTemplates: { 'application/json': '{"statusCode": 200}' },
      }),
      { methodResponses: [{ statusCode: '200' }] }
    );
  }
}
