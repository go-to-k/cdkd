import * as cdk from 'aws-cdk-lib';
import * as sam from 'aws-cdk-lib/aws-sam';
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

    new cdk.CfnOutput(this, 'FunctionLogicalId', {
      description: 'Logical ID of the AWS::Lambda::Function created by macro expansion (sam.CfnFunction emits this as the same logical ID)',
      value: 'HelloFunction',
    });
  }
}
