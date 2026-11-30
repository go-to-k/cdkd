import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7371: an SNS subscription, a topic policy and a queue policy
 * whose logical ids change (a construct renamed). Each new id's create lands
 * on the object the old record holds (`Subscribe` hands back the existing
 * subscription; a queue / topic has one policy), so deleting the old id, or a
 * rollback deleting the new one, must leave that object in place.
 *
 * CDKD_TEST_UPDATE (comma-separated modes):
 *   (unset)       ids SubA / QPolA / TPolA
 *   rename        ids SubB / QPolB / TPolB
 *   back,fail     ids SubA / QPolA / TPolA again, plus a queue whose create
 *                 always fails (out-of-range MessageRetentionPeriod), created
 *                 after the three, so the deploy rolls the new ids back.
 */
export class SnsSqsPolicyRenameStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const g = modes.includes('rename') ? 'B' : 'A';

    const topic = new sns.Topic(this, 'Topic', { topicName: `${id}-topic` });
    const queue = new sqs.Queue(this, 'Queue', {
      queueName: `${id}-queue`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const sub = new sns.CfnSubscription(this, `Sub${g}`, {
      topicArn: topic.topicArn,
      protocol: 'sqs',
      endpoint: queue.queueArn,
    });
    const qpol = new sqs.CfnQueuePolicy(this, `QPol${g}`, {
      queues: [queue.queueUrl],
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'sns.amazonaws.com' },
            Action: 'sqs:SendMessage',
            Resource: queue.queueArn,
            Condition: { ArnEquals: { 'aws:SourceArn': topic.topicArn } },
          },
        ],
      },
    });
    const tpol = new sns.CfnTopicPolicy(this, `TPol${g}`, {
      topics: [topic.topicArn],
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'DenyInsecureTransport',
            Effect: 'Deny',
            Principal: '*',
            Action: 'sns:Publish',
            Resource: topic.topicArn,
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          },
        ],
      },
    });

    // allow-mode-gated-drop: failure-injection queue that never succeeds at CREATE; the rollback and every later step correctly omit it.
    if (modes.includes('fail')) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', { messageRetentionPeriod: 1 });
      failing.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.DELETE;
      failing.addDependency(sub);
      failing.addDependency(qpol);
      failing.addDependency(tpol);
    }
  }
}
