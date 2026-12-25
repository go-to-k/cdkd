import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';

// covers: AWS::CloudFormation::Stack
class KeptNestedStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    const row = this.nestedStackResource as cdk.CfnResource;
    row.overrideLogicalId('Kept');
    // ROW_POLICY=retain-except-on-create keeps the row on update or delete, never on a rolled-back
    // create (DeletionPolicy RetainExceptOnCreate).
    row.applyRemovalPolicy(
      process.env.ROW_POLICY === 'retain-except-on-create'
        ? cdk.RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE
        : cdk.RemovalPolicy.RETAIN
    );

    // A name per phase: a re-added row's child creates its own queue, never one the kept child
    // already holds.
    new sqs.CfnQueue(this, 'KeptQueue', {
      queueName: process.env.CHILD_QUEUE_NAME ?? 'cdkd-9241-unset',
    });
  }
}

/**
 * REMOVE_ROW leaves the stack without the row. FailingQueue depends on the nested row, so the re-added child is created before AWS rejects it
 * and the rollback deletes that child.
 */
export class NestedRetainedChildStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // REMOVE_ROW drops the row from the template: the deploy's removal keeps it (Retain).
    if (process.env.REMOVE_ROW === 'true') return;
    const kept = new KeptNestedStack(this, 'Kept');

    if (process.env.INJECT_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(kept.nestedStackResource!);
    }
  }
}
