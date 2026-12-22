import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

export class LambdaVersioningStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fn = new lambda.Function(this, 'VersionedFn', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'def handler(event, context): return {"statusCode": 200}'
      ),
    });

    const version = new lambda.CfnVersion(this, 'FnVersion', {
      functionName: fn.functionName,
    });

    const alias = new lambda.CfnAlias(this, 'FnAlias', {
      functionName: fn.functionName,
      functionVersion: version.attrVersion,
      name: 'live',
    });

    new cdk.CfnOutput(this, 'FunctionName', {
      value: fn.functionName,
      description: 'Lambda function name',
    });

    new cdk.CfnOutput(this, 'VersionNumber', {
      value: version.attrVersion,
      description: 'Lambda version number',
    });

    new cdk.CfnOutput(this, 'AliasArn', {
      value: alias.ref,
      description: 'Lambda alias ARN',
    });
  }
}
