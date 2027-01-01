import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/** A function that deploys, then (`-c code=missing`) names a code object that is not in S3. */
export class MissingCodeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const missing = lambda.Code.fromBucket(
      s3.Bucket.fromBucketName(this, 'CodeBucket', String(this.node.tryGetContext('codeBucket'))),
      'cdkd-integ-9928/not-there.zip'
    );
    const mode = this.node.tryGetContext('code');
    const common = { runtime: lambda.Runtime.NODEJS_22_X, handler: 'index.handler' };
    new lambda.Function(this, 'Existing', {
      ...common,
      code: mode === 'missing' ? missing : lambda.Code.fromInline('exports.handler=async()=>1;'),
    });
    if (mode === 'missing-new') new lambda.Function(this, 'New', { ...common, code: missing });
  }
}
