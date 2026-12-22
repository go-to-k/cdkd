import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';

/**
 * covers: AWS::SNS::Topic
 * covers: AWS::SNS::Subscription
 * covers: AWS::SQS::Queue
 * covers: AWS::SQS::QueuePolicy
 * covers: AWS::CloudFormation::Stack
 */
export class ImportMigrateRemovedResourceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removed = process.env.CDKD_TEST_UPDATE === 'true';
    const name = (suffix: string): string => `cdkd-integ-mig-removed-${suffix}-${this.region}`;

    const keptTopic = new sns.Topic(this, 'KeptTopic', { topicName: name('kept') });
    const keptQueue = new sqs.Queue(this, 'KeptQueue', {
      queueName: name('kept'),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const inner = new cdk.NestedStack(this, 'Inner');
    if (inner.nestedStackResource) {
      (inner.nestedStackResource as cdk.CfnResource).overrideLogicalId('Inner');
    }
    new sns.Topic(inner, 'InnerKeptTopic', { topicName: name('inner-kept') });

    if (!removed) {
      new sns.Topic(inner, 'InnerRemovedTopic', { topicName: name('inner-plain') });
      new sns.Topic(this, 'RemovedTopic', { topicName: name('plain') });
      keptTopic.addSubscription(new subs.SqsSubscription(keptQueue));
      new sqs.Queue(this, 'RetainedQueue', {
        queueName: name('retained'),
        removalPolicy: cdk.RemovalPolicy.RETAIN,
      });
    }
  }
}
