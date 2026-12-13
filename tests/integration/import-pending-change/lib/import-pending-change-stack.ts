import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * A queue whose template changes while it is out of cdkd state, then adopted
 * back with a plain `cdkd import --resource` (issue #8212).
 *
 * `cdkd deploy` runs WITHOUT `CDKD_TEST_UPDATE`, so the queue's visibility
 * timeout is 30 seconds. After `cdkd state orphan --resource`, the import and
 * everything after it run WITH `CDKD_TEST_UPDATE=true`, which sets 45 seconds.
 * AWS still holds 30, so the import must record 30, leaving the change a
 * pending `cdkd diff` that the next `cdkd deploy` applies.
 *
 * `AnchorQueue` keeps the stack's state record alive while `PendingQueue` is
 * orphaned. Both logical ids are pinned so `verify.sh` names them exactly.
 *
 * covers: AWS::SQS::Queue
 */
export class ImportPendingChangeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const changed = process.env.CDKD_TEST_UPDATE === 'true';

    const pending = new sqs.Queue(this, 'Pending', {
      queueName: `cdkd-integ-import-pending-${this.region}`,
      visibilityTimeout: cdk.Duration.seconds(changed ? 45 : 30),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (pending.node.defaultChild as sqs.CfnQueue).overrideLogicalId('PendingQueue');

    const anchor = new sqs.Queue(this, 'Anchor', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (anchor.node.defaultChild as sqs.CfnQueue).overrideLogicalId('AnchorQueue');
  }
}
