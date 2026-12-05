import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';

/**
 * Fixture for issue #1301: a topic with an email subscription that is never
 * confirmed. The subscription stays in PendingConfirmation forever, and SNS
 * rejects Unsubscribe on it — `cdkd destroy` must skip it (CloudFormation
 * parity) instead of getting permanently stuck.
 *
 * Issue #7715 adds an https subscription (also never confirmed) and an update
 * phase (`CDKD_TEST_UPDATE=pending-attrs`): an attribute change on a pending
 * subscription must apply in place, keeping its ARN. Before the fix cdkd
 * re-created it, and SNS refused the re-Subscribe ("already exists with
 * different attributes").
 */
export class SnsPendingSubscriptionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',').includes('pending-attrs');
    // Per-run endpoints: a pending subscription outlives `destroy` for up to 3
    // days, and a re-run's Subscribe of the same endpoint with different
    // attributes would be refused ("already exists with different attributes").
    const runId = process.env['CDKD_PENDING_RUN_ID'] ?? 'local';

    const topic = new sns.Topic(this, 'PendingSubTopic', {
      topicName: 'cdkd-sns-pending-sub-topic',
    });

    // example.com is reserved (RFC 2606); the confirmation mail goes nowhere,
    // so the subscription is guaranteed to stay PendingConfirmation.
    // #7715 update: a new nested policy under a new MessageBody scope (clear
    // policy, set scope, set policy on a pending subscription).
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

    // example.com answers the confirmation request but never confirms it.
    // #7715 update: a DeliveryPolicy member removed (the issue's repro) and
    // RawMessageDelivery turned on.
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
