import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';

export class SnsPendingSubscriptionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',').includes('pending-attrs');
    // Per-run endpoints: a pending subscription outlives destroy for up to 3 days and blocks a
    // re-Subscribe with different attributes.
    const runId = process.env['CDKD_PENDING_RUN_ID'] ?? 'local';

    const topic = new sns.Topic(this, 'PendingSubTopic', {
      topicName: 'cdkd-sns-pending-sub-topic',
    });

    // example.com is reserved (RFC 2606), so the subscription stays PendingConfirmation.
    topic.addSubscription(
      new subs.EmailSubscription(
        `cdkd-integ-nobody+${runId}@example.com`,
        update
          ? {
              filterPolicyWithMessageBody: {
                order: sns.FilterOrPolicy.policy({
                  kind: sns.FilterOrPolicy.filter(sns.SubscriptionFilter.stringFilter({ allowlist: ['x'] })),
                }),
              },
            }
          : {
              filterPolicy: {
                color: sns.SubscriptionFilter.stringFilter({ allowlist: ['red'] }),
              },
            }
      )
    );

    topic.addSubscription(
      new subs.UrlSubscription(`https://example.com/cdkd-integ-7715/${runId}`, {
        protocol: sns.SubscriptionProtocol.HTTPS,
        rawMessageDelivery: update,
        deliveryPolicy: {
          healthyRetryPolicy: {
            minDelayTarget: cdk.Duration.seconds(2),
            maxDelayTarget: cdk.Duration.seconds(10),
            numRetries: 5,
            ...(update ? {} : { numMaxDelayRetries: 2 }),
          },
        },
      })
    );

    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
  }
}
