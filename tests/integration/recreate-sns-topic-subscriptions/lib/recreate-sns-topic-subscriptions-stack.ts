import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Integ fixture for go-to-k/cdkd#8229: a user-NAMED SNS topic deleted and
 * created again under the same name (`--recreate-via-cc-api`, then
 * `--recreate-via-sdk-provider`) leaves no old subscription live.
 *
 * SNS keeps a deleted topic's subscriptions listed (account-wide
 * `ListSubscriptions`) and delivering for minutes, to a topic re-created under
 * the name too, while `ListSubscriptionsByTopic` shows only the new one. The
 * engine re-creates the stack's `AWS::SNS::Subscription` after the topic's
 * re-create, so before the fix the old subscription stayed live and
 * untracked, even after `cdkd destroy`.
 *
 * covers: AWS::SNS::Topic
 * covers: AWS::SNS::Subscription
 * covers: AWS::SQS::Queue
 */
export class RecreateSnsTopicSubscriptionsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const topic = new sns.CfnTopic(this, 'NamedTopic', {
      topicName: `${this.stackName}-topic`,
    });

    const queue = new sqs.CfnQueue(this, 'EndpointQueue', {});

    new sns.CfnSubscription(this, 'QueueSubscription', {
      topicArn: topic.ref,
      protocol: 'sqs',
      endpoint: queue.attrArn,
    });
  }
}
