import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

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
