import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/** The configuration id prefix; `verify.sh` builds this run's id (and deletes it on exit) from it. */
export const LENS_ID_PREFIX = 'cdkd-integ-sl-';

/**
 * One Cloud Control-routed `AWS::S3::StorageLens` (go-to-k/cdkd#8190). The
 * template declares `Include.Buckets` only; Cloud Control's read model spells
 * the undeclared `Include.Regions` as `[]`, which S3 Control refuses when an
 * update sends it back. The configuration id is account-wide, so it is
 * unique per run (`CDKD_INTEG_RUN_ID`, set by `verify.sh`).
 */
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
