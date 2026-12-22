import * as cdk from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

/**
 * No BucketDeployment on purpose: the object can then be served only from real S3, via the bucket
 * name in state.
 * covers: AWS::S3::Bucket
 * covers: AWS::CloudFront::Distribution
 */
export class LocalStartCloudFrontFromStateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'OriginBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    });

    new cloudfront.Distribution(this, 'Distribution', {
      defaultBehavior: { origin: origins.S3BucketOrigin.withBucketDefaults(bucket) },
      comment: 'cdkd local start-cloudfront --from-state integ fixture',
    });

    new cdk.CfnOutput(this, 'OriginBucketName', { value: bucket.bucketName });
  }
}
