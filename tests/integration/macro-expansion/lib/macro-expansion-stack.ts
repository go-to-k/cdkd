import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sam from 'aws-cdk-lib/aws-sam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

// covers: AWS::IAM::Role
export class MacroExpansionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    this.addTransform('AWS::Serverless-2016-10-31');

    new sam.CfnFunction(this, 'HelloFunction', {
      runtime: 'nodejs20.x',
      handler: 'index.handler',
      inlineCode:
        'exports.handler = async () => ({ statusCode: 200, body: JSON.stringify({ msg: "hello from cdkd macro-expansion integ" }) });',
      timeout: 10,
      memorySize: 128,
    });

    // Keep the explicit name: once it exists, CFn EarlyValidation rejects later expansion
    // changesets, the path verify.sh exercises.
    new ssm.StringParameter(this, 'NamedParameter', {
      parameterName: `/cdkd-integ/macro-expansion/${this.region}/named`,
      stringValue: process.env.CDKD_TEST_UPDATE === 'true' ? 'updated' : 'initial',
    });

    // Its role joins the managed policy ARN with an empty delimiter.
    new lambda.Function(this, 'JoinedRoleFunction', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => 1;'),
    });

    const queue = new sqs.Queue(this, 'Queue');
    new ssm.StringParameter(this, 'JoinedParameter', {
      parameterName: `/cdkd-integ/macro-expansion/${this.region}/joined`,
      stringValue: `name=${queue.queueName};partition=${this.partition}`,
    });
    new cdk.CfnOutput(this, 'JoinedOutput', { value: `queue/${queue.queueName}` });

    new cdk.CfnOutput(this, 'FunctionLogicalId', {
      description: 'Logical ID of the AWS::Lambda::Function created by macro expansion (sam.CfnFunction emits this as the same logical ID)',
      value: 'HelloFunction',
    });
  }
}
