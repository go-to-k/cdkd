import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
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
    // Run-unique names, so a run's fallback cleanup can delete them by name and never touches
    // another run's.
    const runId = process.env.CDKD_KMS_IT_RUN_ID ?? 'local';
    const role = new iam.Role(this, 'HandlerRole', {
      roleName: `${this.stackName}-role-${runId}`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });
    new lambda.Function(this, 'Handler', {
      functionName: `${this.stackName}-fn-${runId}`,
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'index.handler',
      code: lambda.Code.fromAsset('lambda'),
      role,
    });
  }
}
