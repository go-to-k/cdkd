import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * covers: AWS::SQS::Queue
 * covers: AWS::SQS::QueuePolicy
 * covers: AWS::SNS::Topic
 * covers: AWS::SNS::TopicPolicy
 * covers: AWS::SNS::Subscription
 * covers: AWS::SSM::Parameter
 */
export class ReplacedQueueTopicFailedRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const fail = process.env.CDKD_TEST_PHASE === 'fail';
    const suffix = fail ? 'b' : 'a';

    const queue = new sqs.Queue(this, 'Queue', {
      queueName: `${this.stackName}-q-${suffix}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const topic = new sns.Topic(this, 'Topic', { topicName: `${this.stackName}-t-${suffix}` });
    topic.addSubscription(new subs.SqsSubscription(queue, { rawMessageDelivery: true }));
    topic.addToResourcePolicy(
      new cdk.aws_iam.PolicyStatement({
        actions: ['sns:Publish'],
        principals: [new cdk.aws_iam.ServicePrincipal('events.amazonaws.com')],
        resources: [topic.topicArn],
      })
    );

    if (fail) {
      // Reads the new queue's name, so it is created after the replacement.
      new ssm.CfnParameter(this, 'Breaker', {
        name: `${this.stackName}-breaker`,
        type: 'String',
        value: queue.queueName,
        allowedPattern: '^[0-9]+$',
      });
    }
  }
}
