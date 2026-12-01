import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * Two S3 buckets created OUTSIDE the stack (by `verify.sh`), each given an
 * event notification through `Bucket.fromBucketName(...).addEventNotification`,
 * which CDK implements as a `Custom::S3BucketNotifications` per bucket. On an
 * imported bucket CDK's handler tags each configuration `<StackId>-<hash>` and,
 * on Delete, removes only the configurations under its own `<StackId>-` prefix
 * (issue #7411).
 *
 * `cdk deploy` creates both through CloudFormation; `cdkd import
 * --migrate-from-cloudformation` adopts them. `CDKD_TEST_UPDATE=true` changes
 * bucket U's prefix filter (`v1/` -> `v2/`), an in-place Update of its custom
 * resource; bucket D's stays as CloudFormation created it until `cdkd destroy`.
 *
 * covers: Custom::S3BucketNotifications
 * covers: AWS::SQS::Queue
 * covers: AWS::SQS::QueuePolicy
 */
export class ImportMigrateCustomResourceStackIdStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const bucketU = process.env.CDKD_INTEG_CRSID_BUCKET_U;
    const bucketD = process.env.CDKD_INTEG_CRSID_BUCKET_D;
    if (!bucketU || !bucketD) {
      throw new Error('CDKD_INTEG_CRSID_BUCKET_U and CDKD_INTEG_CRSID_BUCKET_D must name the pre-created buckets');
    }
    const updated = process.env.CDKD_TEST_UPDATE === 'true';

    const queue = new sqs.Queue(this, 'Queue', {
      queueName: `cdkd-integ-crsid-${this.region}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const destination = new s3n.SqsDestination(queue);

    s3.Bucket.fromBucketName(this, 'UpdatedBucket', bucketU).addEventNotification(
      s3.EventType.OBJECT_CREATED,
      destination,
      { prefix: updated ? 'v2/' : 'v1/' }
    );
    s3.Bucket.fromBucketName(this, 'DestroyedBucket', bucketD).addEventNotification(
      s3.EventType.OBJECT_REMOVED,
      destination
    );
  }
}
