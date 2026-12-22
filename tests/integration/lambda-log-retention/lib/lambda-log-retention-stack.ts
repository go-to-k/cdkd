import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';

/** covers: Custom::LogRetention */
export class LambdaLogRetentionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const retention =
      process.env.CDKD_TEST_UPDATE === 'true'
        ? logs.RetentionDays.TWO_WEEKS
        : logs.RetentionDays.ONE_WEEK;

    const fn = new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      logRetention: retention,
      code: lambda.Code.fromInline("exports.handler = async () => 'ok';"),
    });

    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
  }
}
