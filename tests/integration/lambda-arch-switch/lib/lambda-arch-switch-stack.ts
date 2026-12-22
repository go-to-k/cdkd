import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

export class LambdaArchSwitchStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const toArm = process.env.CDKD_TEST_UPDATE === 'true';

    const fn = new lambda.Function(this, 'ArchFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      architecture: toArm ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64,
      code: lambda.Code.fromInline('exports.handler = async () => process.arch;'),
    });

    new cdk.CfnOutput(this, 'FnName', { value: fn.functionName });
  }
}
