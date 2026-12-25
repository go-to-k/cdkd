import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/**
 * The bucket starts on the SDK provider; the update adds `accessControl`, which the SDK provider
 * does not write, so it moves to Cloud Control in place. Its filterless lifecycle rule is one the
 * S3 provider's fold rewrites (go-to-k/cdkd#9300).
 */
export class S3AclCcMoveDiffStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const bucket = new s3.Bucket(this, 'Bucket', {
      versioned: true,
      objectOwnership: s3.ObjectOwnership.OBJECT_WRITER,
      lifecycleRules: [
        {
          id: 'expire',
          expiration: cdk.Duration.days(30),
          noncurrentVersionExpiration: cdk.Duration.days(7),
        },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      ...(update ? { accessControl: s3.BucketAccessControl.LOG_DELIVERY_WRITE } : {}),
    });
    (bucket.node.defaultChild as s3.CfnBucket).overrideLogicalId('Bucket');
  }
}
