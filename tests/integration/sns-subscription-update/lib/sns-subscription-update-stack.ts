import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * covers: AWS::SNS::Subscription
 * covers: AWS::SNS::Topic
 * covers: AWS::SQS::Queue
 */
/** SNS refuses this policy at Subscribe: a numeric operator with no number. */
const REFUSED_FILTER_POLICY = { kind: [{ numeric: ['<'] }] };

export class SnsSubscriptionUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const topic = new sns.Topic(this, 'Topic', {
      topicName: 'cdkd-sub-update-topic',
    });

    const queue = new sqs.Queue(this, 'Queue', {
      queueName: 'cdkd-sub-update-queue',
    });

    const deadLetterQueue = new sqs.Queue(this, 'DeadLetterQueue', {
      queueName: 'cdkd-sub-update-dlq',
    });

    // Modes must only toggle properties: a mode-gated resource is deleted by every later step that
    // omits the token.
    const modes = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',');
    const rawDelivery = modes.includes('raw-delivery');
    const dropFilter = modes.includes('drop-filter');
    const filterC = modes.includes('filter-c');
    const filterD = modes.includes('filter-d');
    const filterRefused = modes.includes('filter-refused');
    const filterPolicy = filterRefused
      ? REFUSED_FILTER_POLICY
      : dropFilter
        ? undefined
        : { kind: [filterD ? 'd' : filterC ? 'c' : modes.includes('filter-b') ? 'b' : 'a'] };
    const filterPolicyScope =
      filterRefused || (!dropFilter && !filterD && (filterC || modes.includes('body-scope')))
        ? 'MessageBody'
        : undefined;

    // Pass rawMessageDelivery explicitly even when false: if left to the AWS default, a dropped
    // `false` could not be told from a forwarded one.
    const subscription = new sns.CfnSubscription(this, 'StandaloneSubscription', {
      topicArn: topic.topicArn,
      protocol: 'sqs',
      endpoint: queue.queueArn,
      rawMessageDelivery: rawDelivery,
      filterPolicy,
      filterPolicyScope,
      redrivePolicy: modes.includes('dlq')
        ? { deadLetterTargetArn: deadLetterQueue.queueArn }
        : undefined,
      deliveryPolicy: modes.includes('delivery')
        ? {
            healthyRetryPolicy: {
              minDelayTarget: 1,
              maxDelayTarget: 20,
              numRetries: 3,
              numMinDelayRetries: 0,
              numMaxDelayRetries: 0,
              numNoDelayRetries: 0,
              backoffFunction: 'linear',
            },
          }
        : undefined,
    });

    if (modes.includes('retain-replace')) {
      subscription.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;
    }

    // allow-mode-gated-drop: failure-injection parameter that never succeeds at CREATE; the rollback and every later step correctly omit it.
    if (modes.includes('fail-after')) {
      const breaker = new ssm.CfnParameter(this, 'Breaker', {
        type: 'String',
        value: 'not-a-number',
        allowedPattern: '^[0-9]+$',
      });
      breaker.addDependency(subscription);
    }

    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
    new cdk.CfnOutput(this, 'QueueArn', { value: queue.queueArn });
    // Use `attrArn` (GetAtt): `Ref` also returns the ARN, so it would pass even if the attribute
    // was never recorded.
    new cdk.CfnOutput(this, 'SubscriptionArn', { value: subscription.attrArn });
  }
}
