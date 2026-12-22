import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';

// covers: AWS::SNS::Subscription
export class SnsInlineSubscriptionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const queueA = new sqs.CfnQueue(this, 'QueueA', {
      queueName: 'cdkd-sns-inline-sub-queue-a',
    });
    const queueB = new sqs.CfnQueue(this, 'QueueB', {
      queueName: 'cdkd-sns-inline-sub-queue-b',
    });

    const endpoint = isUpdate ? queueB.attrArn : queueA.attrArn;

    const topic = new sns.CfnTopic(this, 'Topic', {
      topicName: 'cdkd-sns-inline-sub-topic',
      subscription: [
        {
          protocol: 'sqs',
          endpoint,
        },
      ],
    });

    new cdk.CfnOutput(this, 'TopicArn', { value: topic.ref });
    new cdk.CfnOutput(this, 'QueueAArn', { value: queueA.attrArn });
    new cdk.CfnOutput(this, 'QueueBArn', { value: queueB.attrArn });
  }
}
