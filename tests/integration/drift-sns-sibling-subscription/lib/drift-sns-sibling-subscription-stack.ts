import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::SNS::Topic
 * covers: AWS::SNS::Subscription
 */
export class DriftSnsSiblingSubscriptionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const queueA = new sqs.CfnQueue(this, 'QueueA', { visibilityTimeout: 30 });
    const queueB = new sqs.CfnQueue(this, 'QueueB', {
      redrivePolicy: { deadLetterTargetArn: queueA.attrArn, maxReceiveCount: 5 },
    });
    const queueC = new sqs.CfnQueue(this, 'QueueC');

    const topic = new sns.CfnTopic(this, 'Topic', {
      displayName: modes.includes('display') ? 'cdkd-6610-v2' : 'cdkd-6610-v1',
      subscription: [{ protocol: 'sqs', endpoint: queueA.attrArn }],
    });

    // allow-mode-gated-drop: the removal IS the arm (its delete unsubscribes queue B, and the deploy must prune the topic's baseline).
    if (modes.includes('sub') && !modes.includes('nosub')) {
      new sns.CfnSubscription(this, 'SubscriptionB', {
        topicArn: topic.ref,
        protocol: 'sqs',
        endpoint: queueB.attrArn,
      });
    }

    new cdk.CfnOutput(this, 'TopicArn', { value: topic.ref });
    new cdk.CfnOutput(this, 'QueueAArn', { value: queueA.attrArn });
    new cdk.CfnOutput(this, 'QueueBArn', { value: queueB.attrArn });
    new cdk.CfnOutput(this, 'QueueCArn', { value: queueC.attrArn });
  }
}
