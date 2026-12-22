import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';

export class LambdaDurableReplacementStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const heldName = process.env.CDKD_TEST_HELD_NAME;
    // The name must be declared: an un-named replacement gets a new name and never collides.
    const declaredName = process.env.CDKD_TEST_FN_NAME;
    if (declaredName === undefined || declaredName === '') {
      throw new Error('CDKD_TEST_FN_NAME must name the function (verify.sh sets it per run)');
    }

    const fn = new lambda.Function(this, 'DurableFn', {
      functionName: heldName !== undefined && heldName !== '' ? heldName : declaredName,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
      description: removal ? 'cdkd-integ durable dropped' : 'cdkd-integ durable present',
    });

    // Lambda refuses the key unless its key policy lets the Lambda service principal use it; a
    // role grant alone is not enough.
    const keyAlias = process.env.CDKD_TEST_KEY_ALIAS;
    if (keyAlias === undefined || keyAlias === '') {
      throw new Error('CDKD_TEST_KEY_ALIAS must name the key alias (verify.sh sets it per run)');
    }
    const durableKey = new kms.Key(this, 'DurableKey', {
      alias: keyAlias,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });
    durableKey.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
        actions: [
          'kms:Encrypt',
          'kms:Decrypt',
          'kms:ReEncrypt*',
          'kms:GenerateDataKey*',
          'kms:DescribeKey',
          'kms:CreateGrant',
        ],
        resources: ['*'],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      })
    );
    durableKey.grantEncryptDecrypt(fn);

    if (!removal) {
      const cfnFn = fn.node.defaultChild as lambda.CfnFunction;
      cfnFn.addPropertyOverride('DurableConfig', {
        ExecutionTimeout: 3600,
        RetentionPeriodInDays: 14,
        KMSKeyArn: durableKey.keyArn,
      });
    }

    new cdk.CfnOutput(this, 'FunctionName', {
      value: fn.functionName,
      description: 'Declared Lambda function name (stable across the replacement)',
    });
  }
}
