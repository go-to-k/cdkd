import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * `AnchorQueue` keeps the stack's state record alive while `PendingQueue` is orphaned.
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
