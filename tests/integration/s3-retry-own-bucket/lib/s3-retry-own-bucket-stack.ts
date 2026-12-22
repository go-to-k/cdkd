import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';

export class S3RetryOwnBucketStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const bucket = new s3.CfnBucket(this, 'Bucket', {
      bucketName: `cdkd-s3rob-${cdk.Stack.of(this).account}`,
      // Keep this config write: outside us-east-1 it moves CreationDate before the tagging
      // failure, so identity must be read after it.
      versioningConfiguration: { status: 'Enabled' },
      tags: [{ key: 'cdkd:integ-fixture', value: 's3-retry-own-bucket' }],
    });
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
