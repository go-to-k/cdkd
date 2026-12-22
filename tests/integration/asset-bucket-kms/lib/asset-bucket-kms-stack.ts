import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * A Lambda function whose code is a file asset: verify.sh publishes it into an
 * asset bucket that `cdkd bootstrap --bootstrap-kms-key-id` encrypted, so the
 * create proves Lambda reads a KMS-encrypted asset object.
 *
 * covers: AWS::Lambda::Function
 * covers: AWS::IAM::Role
 */
export class AssetBucketKmsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new lambda.Function(this, 'Handler', {
      // Run-unique, so a run's cleanup can never touch another run's function.
      functionName: `${this.stackName}-fn-${process.env.CDKD_KMS_IT_RUN_ID ?? 'local'}`,
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'index.handler',
      code: lambda.Code.fromAsset('lambda'),
    });
  }
}
