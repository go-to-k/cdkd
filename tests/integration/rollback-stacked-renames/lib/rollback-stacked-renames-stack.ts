import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export class RollbackStackedRenamesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const suffix = process.env.CDKD_TEST_SUFFIX ?? 'a';

    const queue = new sqs.CfnQueue(this, 'Queue', { queueName: `cdkd-integ-8842-q-${suffix}` });
    const topic = new sns.CfnTopic(this, 'Topic', { topicName: `cdkd-integ-8842-t-${suffix}` });
    const rule = new events.CfnRule(this, 'Rule', {
      name: `cdkd-integ-8842-r-${suffix}`,
      eventPattern: { source: ['cdkd.integ.8842'] },
      state: 'DISABLED',
    });
    const hub = new sns.CfnTopic(this, 'Hub', { topicName: 'cdkd-integ-8842-hub' });
    const subscription = new sns.CfnSubscription(this, 'Subscription', {
      topicArn: hub.ref,
      protocol: 'sqs',
      endpoint: queue.attrArn,
    });

    if (process.env.CDKD_TEST_FAIL === '1') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      for (const before of [queue, topic, rule, subscription]) failing.addDependency(before);
    }
  }
}
