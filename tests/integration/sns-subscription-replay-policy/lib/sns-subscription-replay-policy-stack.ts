import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7538: removing `ReplayPolicy` from an `AWS::SNS::Subscription`
 * re-created the subscription (a new ARN; deliveries lost in the gap), where
 * CloudFormation clears it IN PLACE (`SetSubscriptionAttributes ReplayPolicy
 * "{}"`, real A/B: same subscription ARN, no ReplayPolicy read back).
 *
 * A replay needs an archive: a FIFO topic with an `ArchivePolicy`, and a FIFO
 * queue subscribed through an L1 (a stable logical id across phases). The
 * replay's `StartingPoint` must fall inside the archive, which starts when the
 * topic is created, so `verify.sh` passes it in a LATER deploy
 * (`CDKD_TEST_REPLAY_FROM`, an ISO timestamp); without it the subscription
 * declares no ReplayPolicy. SNS refuses to delete a topic that still has an
 * archive ("Cannot delete a topic with an ArchivePolicy", CloudFormation's
 * delete fails the same way), so `CDKD_TEST_NO_ARCHIVE=true` drops it before
 * the destroy.
 *
 * covers: AWS::SNS::Subscription
 * covers: AWS::SNS::Topic
 * covers: AWS::SQS::Queue
 * covers: AWS::SQS::QueuePolicy
 */
export class SnsSubscriptionReplayPolicyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const replayFrom = process.env.CDKD_TEST_REPLAY_FROM;
    const archive = process.env.CDKD_TEST_NO_ARCHIVE !== 'true';

    const topic = new sns.Topic(this, 'Topic', {
      // A fixed name, so verify.sh's cleanup can find an archived topic a
      // failed first deploy left behind.
      topicName: 'cdkd-integ-replay-policy',
      fifo: true,
      contentBasedDeduplication: true,
      ...(archive && { messageRetentionPeriodInDays: 1 }),
    });
    const queue = new sqs.Queue(this, 'Queue', { fifo: true });
    queue.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('sns.amazonaws.com')],
        actions: ['sqs:SendMessage'],
        resources: [queue.queueArn],
        conditions: { ArnEquals: { 'aws:SourceArn': topic.topicArn } },
      })
    );

    const subscription = new sns.CfnSubscription(this, 'ReplaySubscription', {
      topicArn: topic.topicArn,
      protocol: 'sqs',
      endpoint: queue.queueArn,
      ...(replayFrom !== undefined && {
        replayPolicy: { PointType: 'Timestamp', StartingPoint: replayFrom },
      }),
    });
    const policy = queue.node.tryFindChild('Policy');
    if (policy !== undefined) subscription.node.addDependency(policy);

    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
    new cdk.CfnOutput(this, 'QueueUrl', { value: queue.queueUrl });
  }
}
