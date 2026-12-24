import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export const TOPIC_NAME = 'cdkd-integ-state-destroy-order-topic';
export const QUEUE_NAME = 'cdkd-integ-state-destroy-order-queue';
export const EXPORT_NAME = 'CdkdStateDestroyOrder-TopicArn';

export class ProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const topic = new sns.Topic(this, 'Topic', { topicName: TOPIC_NAME });
    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn, exportName: EXPORT_NAME });
  }
}

export class ConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const queue = new sqs.Queue(this, 'Queue', { queueName: QUEUE_NAME });
    new sns.CfnSubscription(this, 'Sub', {
      topicArn: cdk.Fn.importValue(EXPORT_NAME),
      protocol: 'sqs',
      endpoint: queue.queueArn,
    });
  }
}
