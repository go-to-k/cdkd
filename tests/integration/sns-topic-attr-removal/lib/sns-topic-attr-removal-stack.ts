import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** `UnsetTopic` must never declare `TracingConfig`: verify.sh needs its drift baseline to be `''`. */
export class SnsTopicAttrRemovalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const rollback = process.env.CDKD_TEST_ROLLBACK === 'true';

    const standard = new sns.Topic(this, 'StandardTopic', {
      displayName: 'cdkd-6226-kept',
      ...(removal ? {} : { tracingConfig: sns.TracingConfig.ACTIVE, signatureVersion: '2' }),
    });

    const fifo = new sns.Topic(this, 'FifoTopic', {
      fifo: true,
      ...(removal ? {} : { contentBasedDeduplication: true, messageRetentionPeriodInDays: 7 }),
      ...(rollback ? { signatureVersion: '2', messageRetentionPeriodInDays: 7 } : {}),
    });

    if (rollback) {
      // Out of range (min 60): AWS refuses the create, after the topic update.
      const fail = new sqs.CfnQueue(this, 'FailQueue', { messageRetentionPeriod: 1 });
      fail.node.addDependency(fifo);
    }

    new sns.Topic(this, 'UnsetTopic');

    new cdk.CfnOutput(this, 'StandardTopicArn', { value: standard.topicArn });
    new cdk.CfnOutput(this, 'FifoTopicArn', { value: fifo.topicArn });
  }
}
