import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** covers: AWS::S3::Bucket */
export class DriftS3FreshBucketBaselineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new s3.CfnBucket(this, 'Bucket', {}).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}

/** covers: AWS::S3::Bucket, AWS::SQS::Queue */
export class DriftS3NoRollbackBaselineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const bucket = new s3.CfnBucket(this, 'Bucket', {});
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const kept = new sqs.CfnQueue(this, 'KeptQueue', { visibilityTimeout: 60 });
    kept.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    if (process.env.CDKD_TEST_FIXED !== 'true') {
      const queue = new sqs.CfnQueue(this, 'RefusedQueue', { messageRetentionPeriod: 1 });
      queue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      queue.addDependency(bucket);
      queue.addDependency(kept);
    }
  }
}
