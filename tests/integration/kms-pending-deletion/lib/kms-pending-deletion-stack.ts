import * as cdk from 'aws-cdk-lib';
import * as kms from 'aws-cdk-lib/aws-kms';
import type { Construct } from 'constructs';

/**
 * Three keys (go-to-k/cdkd#8786): `LiveKey` stays live, `RemovedKey` and
 * `DestroyedKey` are scheduled for deletion out of band by `verify.sh`.
 * `DestroyedKey` carries an alias. `CDKD_TEST_REMOVAL=true` drops `RemovedKey` from the template, so the deploy
 * deletes a key already pending deletion.
 */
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
    // The alias outlives its key's scheduled deletion until destroy deletes it.
    destroyedKey.addAlias('alias/cdkd-integ-kms-pending-deletion');
  }
}
