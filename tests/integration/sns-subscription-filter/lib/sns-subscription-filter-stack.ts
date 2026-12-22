import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * covers: AWS::SNS::Subscription
 * covers: AWS::SNS::Topic
 * covers: AWS::SQS::Queue
 * covers: AWS::SQS::QueuePolicy
 */
export class SnsSubscriptionFilterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const topic = new sns.Topic(this, 'Topic', {
      topicName: 'cdkd-sns-filter-topic',
    });
    const queue = new sqs.Queue(this, 'Queue', {
      queueName: 'cdkd-sns-filter-queue',
    });

    topic.addSubscription(
      new subs.SqsSubscription(queue, {
        rawMessageDelivery: true,
        filterPolicy: {
          color: sns.SubscriptionFilter.stringFilter({
            allowlist: ['red', 'green'],
          }),
          weight: sns.SubscriptionFilter.numericFilter({
            greaterThan: 10,
          }),
        },
      }),
    );

    const shrink = (process.env.CDKD_TEST_UPDATE ?? '').split(',').includes('shrink');
    const policyQueueA = new sqs.Queue(this, 'PolicyQueueA', {
      queueName: 'cdkd-sns-filter-policy-a',
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const policyQueueB = new sqs.Queue(this, 'PolicyQueueB', {
      queueName: 'cdkd-sns-filter-policy-b',
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const multiQueuePolicy = new sqs.QueuePolicy(this, 'MultiQueuePolicy', {
      queues: shrink ? [policyQueueA] : [policyQueueA, policyQueueB],
    });
    multiQueuePolicy.document.addStatements(
      new iam.PolicyStatement({
        sid: 'TopicSend',
        principals: [new iam.ServicePrincipal('sns.amazonaws.com')],
        actions: ['sqs:SendMessage'],
        resources: [policyQueueA.queueArn, policyQueueB.queueArn],
        conditions: { ArnEquals: { 'aws:SourceArn': topic.topicArn } },
      }),
    );

    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const overlapQueueC = new sqs.Queue(this, 'OverlapQueueC', {
      queueName: 'cdkd-sns-filter-overlap-c',
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const overlapQueueD = new sqs.Queue(this, 'OverlapQueueD', {
      queueName: 'cdkd-sns-filter-overlap-d',
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    // SQS requires exactly one resource per statement; the same document goes to both queues.
    const sendStatement = (sid: string, queue: sqs.IQueue = overlapQueueC): Record<string, unknown> => ({
      Sid: sid,
      Effect: 'Allow',
      Principal: { Service: 'sns.amazonaws.com' },
      Action: 'sqs:SendMessage',
      Resource: queue.queueArn,
      Condition: { ArnEquals: { 'aws:SourceArn': topic.topicArn } },
    });
    // allow-mode-gated-drop: its CREATE always fails, so no record exists for a later deploy to delete.
    if (modes.includes('overlapfail')) {
      new sqs.CfnQueuePolicy(this, 'OverlapFailPolicy', {
        queues: [
          overlapQueueC.queueUrl,
          overlapQueueD.queueUrl,
          // No such queue: SetQueueAttributes fails after C and D were written.
          `https://sqs.${this.region}.${this.urlSuffix}/${this.account}/cdkd-sns-filter-overlap-missing`,
        ],
        policyDocument: {
          Version: '2012-10-17',
          Statement: [
            sendStatement('OverlapFail'),
            sendStatement('OverlapFailD', overlapQueueD),
            // Raw account id on purpose (L1 keeps it): SQS stores the root ARN, and the entry's
            // delete must still match it.
            {
              Sid: 'RawAccount',
              Effect: 'Allow',
              Principal: { AWS: this.account },
              Action: 'sqs:GetQueueAttributes',
              Resource: overlapQueueC.queueArn,
            },
          ],
        },
      });
    }
    if (modes.includes('overlapown')) {
      new sqs.CfnQueuePolicy(this, 'OverlapOwnPolicy', {
        queues: [overlapQueueC.queueUrl],
        policyDocument: {
          Version: '2012-10-17',
          Statement: [
            sendStatement('OverlapOwn'),
            ...(modes.includes('overlapownv2') ? [sendStatement('OverlapOwnV2')] : []),
          ],
        },
      });
    }

    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
    new cdk.CfnOutput(this, 'QueueUrl', { value: queue.queueUrl });
  }
}
