import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * A handler that answers every request with the `Fn::Base64` form of a NoEcho value in the
 * `PhysicalResourceId` and in a `Data` key. The create answers a plain id, so that the record holds
 * none of it.
 * covers: AWS::CloudFormation::CustomResource
 */
export class CrNoEchoAnswerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const value = process.env.CDKD_TEST_NOECHO_VALUE;
    if (!value) throw new Error('CDKD_TEST_NOECHO_VALUE is required');
    const token = new cdk.CfnParameter(this, 'Token', { noEcho: true, default: value });

    const handler = new lambda.Function(this, 'Handler', {
      functionName: `${this.stackName}-handler`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      code: lambda.Code.fromInline(`
const response = require('cfn-response');
exports.handler = (event, context) => {
  const encoded = event.ResourceProperties.Encoded;
  const id = event.RequestType === 'Delete' ? 'gone-' + encoded : 'cdkd-integ-answer';
  response.send(event, context, response.SUCCESS, { ['key-' + encoded]: 'v' }, id);
};
`),
    });

    new cdk.CustomResource(this, 'Answer', {
      serviceToken: handler.functionArn,
      resourceType: 'Custom::CdkdAnswer',
      properties: {
        Encoded: cdk.Fn.base64(token.valueAsString),
        Version: process.env.CDKD_TEST_UPDATE === 'true' ? '2' : '1',
      },
    });
  }
}
