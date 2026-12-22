import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';

// covers: AWS::Lambda::Url
export class ImportLambdaUrlAttributesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fn = new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline('def handler(event, context):\n    return {"statusCode": 200}\n'),
    });
    const url = fn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });
    (url.node.defaultChild as cdk.CfnResource).overrideLogicalId('Url');

    const urlParam = new ssm.StringParameter(this, 'UrlParam', { stringValue: url.url });
    (urlParam.node.defaultChild as cdk.CfnResource).overrideLogicalId('UrlParam');
    const arnParam = new ssm.StringParameter(this, 'ArnParam', { stringValue: url.functionArn });
    (arnParam.node.defaultChild as cdk.CfnResource).overrideLogicalId('ArnParam');
  }
}
