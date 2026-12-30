import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';

/**
 * DefaultEventHold is an override (aws-cdk-lib lacks it). Keep it in phases 1-2b, else UPDATE
 * tests removal; omit it for `Rule: {}`, which it would refill.
 *   covers: AWS::S3::Bucket
 */
export class S3ObjectLockStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // The event hold must be <= retention or S3 refuses the whole Put, so these two pairs move
    // together.
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const retentionDays = isUpdate ? 5 : 1;
    const eventHoldDays = isUpdate ? 3 : 1;

    const emptyRule = process.env.CDKD_TEST_EMPTY_RULE === 'true';
    const bucket = new s3.CfnBucket(this, 'Bucket', {
      bucketName: `cdkd-objectlock-test-${cdk.Stack.of(this).account}`,
      objectLockEnabled: true,
      objectLockConfiguration: {
        objectLockEnabled: 'Enabled',
        rule: emptyRule
          ? {}
          : {
              defaultRetention: {
                mode: 'GOVERNANCE',
                days: retentionDays,
              },
            },
      },
    });
    if (!emptyRule) {
      bucket.addPropertyOverride(
        'ObjectLockConfiguration.Rule.DefaultRetention.DefaultEventHold.Days',
        eventHoldDays
      );
    }
    bucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'BucketName', { value: bucket.ref });

    const lateFlagBucket = new s3.CfnBucket(this, 'LateFlagBucket', {
      bucketName: `cdkd-objectlock-late-${cdk.Stack.of(this).account}`,
      versioningConfiguration: {
        status: process.env.CDKD_TEST_SUSPEND === 'true' ? 'Suspended' : 'Enabled',
      },
      ...(isUpdate ? { objectLockEnabled: true } : {}),
      // S3 refuses a notification to a queue that does not exist, before cdkd sends the lock.
      ...(process.env.CDKD_TEST_REFUSED === 'true'
        ? {
            objectLockConfiguration: { objectLockEnabled: 'Enabled' },
            notificationConfiguration: {
              queueConfigurations: [
                {
                  event: 's3:ObjectCreated:*',
                  queue: `arn:aws:sqs:${this.region}:${this.account}:cdkd-objectlock-no-such-queue`,
                },
              ],
            },
          }
        : {}),
    });
    lateFlagBucket.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
  }
}
