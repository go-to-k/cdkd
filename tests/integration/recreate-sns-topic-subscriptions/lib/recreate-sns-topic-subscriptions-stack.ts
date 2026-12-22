import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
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
