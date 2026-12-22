import * as cdk from 'aws-cdk-lib';
import * as kms from 'aws-cdk-lib/aws-kms';
import type { Construct } from 'constructs';

export class KmsPendingDeletionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removal = process.env['CDKD_TEST_REMOVAL'] === 'true';
    const pendingWindow = cdk.Duration.days(7);
    new kms.Key(this, 'LiveKey', { removalPolicy: cdk.RemovalPolicy.DESTROY, pendingWindow });
    if (!removal) {
      new kms.Key(this, 'RemovedKey', { removalPolicy: cdk.RemovalPolicy.DESTROY, pendingWindow });
    }
    const destroyedKey = new kms.Key(this, 'DestroyedKey', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow,
    });
    destroyedKey.addAlias('alias/cdkd-integ-kms-pending-deletion');
  }
}
