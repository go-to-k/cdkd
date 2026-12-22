import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**   covers: AWS::Lambda::Function */
export class LambdaEnvRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const env: Record<string, string> = { KEEP: 'yes' };
    if (process.env.CDKD_TEST_UPDATE !== 'true') {
      env.TOREMOVE = 'bye';
    }

    new lambda.Function(this, 'Fn', {
      functionName: `${this.stackName}-fn`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
      environment: env,
    });
  }
}
