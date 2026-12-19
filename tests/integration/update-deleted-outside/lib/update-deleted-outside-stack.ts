import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#6106: an UPDATE of a resource deleted outside cdkd fails on
 * AWS's not-found. The deploy must name the resource as deleted outside cdkd
 * and keep no `--revert-failed` record, which could never succeed.
 *
 * `CDKD_TEST_UPDATE` (comma-separated modes):
 *   - unset:   Target (VisibilityTimeout 30) and Survivor.
 *   - update:  Target's VisibilityTimeout 30 -> 60 (the update that fails once
 *              verify.sh has deleted Target out of band, and the restore step).
 *   - removed: Target leaves the app (the printed remedy's first deploy).
 * Survivor never changes: the deploy's other resource, untouched throughout.
 * Reader (go-to-k/cdkd#8655) names Target as its dead-letter queue whenever
 * Target is in the app: once verify.sh clears that out of band and deletes
 * Target, `cdkd drift --revert` must refuse Reader's revert, which would send
 * the deleted queue's ARN.
 */
export class UpdateDeletedOutsideStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = new Set((process.env['CDKD_TEST_UPDATE'] ?? '').split(',').filter(Boolean));

    let target: sqs.Queue | undefined;
    if (!modes.has('removed')) {
      target = new sqs.Queue(this, 'Target', {
        visibilityTimeout: cdk.Duration.seconds(modes.has('update') ? 60 : 30),
      });
      // Fixed logical ids: verify.sh reads the records and greps the lines by them.
      (target.node.defaultChild as sqs.CfnQueue).overrideLogicalId('Target');
    }
    const reader = new sqs.Queue(this, 'Reader', {
      ...(target ? { deadLetterQueue: { queue: target, maxReceiveCount: 3 } } : {}),
    });
    (reader.node.defaultChild as sqs.CfnQueue).overrideLogicalId('Reader');
    const survivor = new sqs.Queue(this, 'Survivor');
    (survivor.node.defaultChild as sqs.CfnQueue).overrideLogicalId('Survivor');
  }
}
