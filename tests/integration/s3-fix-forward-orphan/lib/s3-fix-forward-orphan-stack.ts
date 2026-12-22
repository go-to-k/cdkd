import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';

/**
 * L1 buckets with only SDK-handled properties keep every bucket on the SDK route (`provisionedBy:
 * sdk`).
 */
export class S3FixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 's3-fix-forward-orphan');
    const account = cdk.Stack.of(this).account;

    new s3.CfnBucket(this, 'BaseBucket', { bucketName: `cdkd-s3ffo-base-${account}` });

    if (process.env.WITH_ORPHANS === 'true') {
      const suffix = process.env.ORPHAN_FIX_FORWARD === 'true' ? '-b' : '';
      for (const [logicalId, stem] of [
        ['OrphanA', 'a'],
        ['OrphanC', 'c'],
        ['OrphanD', 'd'],
        ['OrphanE', 'e'],
        ['OrphanF', 'f'],
      ] as const) {
        new s3.CfnBucket(this, logicalId, {
          bucketName: `cdkd-s3ffo-${stem}${suffix}-${account}`,
          versioningConfiguration: { status: 'Enabled' },
          // autoDeleteObjects opt-in on purpose: a failed CREATE's orphan must still never be
          // emptied.
          ...((stem === 'd' || stem === 'e' || stem === 'f') && {
            tags: [{ key: 'aws-cdk:auto-delete-objects', value: 'true' }],
          }),
        });
      }
    }
  }
}
