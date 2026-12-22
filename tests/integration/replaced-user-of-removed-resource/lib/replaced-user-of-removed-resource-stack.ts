import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

export class ReplacedUserOfRemovedStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const renamed = process.env.CDKD_TEST_UPDATE === 'true';

    const fn = new lambda.Function(this, 'Fn', {
      functionName: `${this.stackName}-fn-${renamed ? 'v2' : 'v1'}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => "ok";'),
    });
    new lambda.Alias(this, 'Live', { aliasName: 'live', version: fn.currentVersion });
  }
}
