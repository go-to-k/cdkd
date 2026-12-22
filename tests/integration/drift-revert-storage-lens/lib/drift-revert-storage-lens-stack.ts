import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/** verify.sh repeats this prefix to build and delete the run's configuration id; keep them in sync. */
export const LENS_ID_PREFIX = 'cdkd-integ-sl-';

/** Storage Lens configuration ids are account-wide, so each run needs a unique one. */
export class DriftRevertStorageLensStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const runId = process.env['CDKD_INTEG_RUN_ID'] ?? 'local';
    const bucket = new s3.Bucket(this, 'Bucket', {
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new s3.CfnStorageLens(this, 'Lens', {
      storageLensConfiguration: {
        id: `${LENS_ID_PREFIX}${runId}`,
        isEnabled: true,
        accountLevel: { bucketLevel: {} },
        include: { buckets: [bucket.bucketArn] },
      },
    });
  }
}
