import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/**
 * One bare `AWS::S3::Bucket` (an L1 with no properties, so a cdkd-generated
 * name), created fresh on every run (go-to-k/cdkd#8569).
 *
 * covers: AWS::S3::Bucket
 */
export class DriftS3FreshBucketBaselineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new s3.CfnBucket(this, 'Bucket', {}).applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
