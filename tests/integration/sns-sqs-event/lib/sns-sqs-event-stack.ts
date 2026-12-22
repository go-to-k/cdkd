import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as eventsources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as iam from 'aws-cdk-lib/aws-iam';

// covers: AWS::Lambda::Permission
// covers: AWS::SNS::Subscription
export class SnsSqsEventStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // SQS SetQueueAttributes merges; CloudFormation also keeps a removed SqsManagedSseEnabled, so
    // the live queue stays false.
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    new sqs.CfnQueue(this, 'SseRemovalQueue', {
      queueName: 'cdkd-sns-sqs-test-sse-removal',
      ...(removal ? {} : { sqsManagedSseEnabled: false }),
    });

    const feedbackRole = new iam.Role(this, 'DeliveryStatusRole', {
      assumedBy: new iam.ServicePrincipal('sns.amazonaws.com'),
    });
    new sns.CfnTopic(this, 'DeliveryStatusTopic', {
      topicName: 'cdkd-sns-sqs-test-delivery-status',
      ...(removal
        ? {}
        : {
            deliveryStatusLogging: [
              {
                protocol: 'lambda',
                successFeedbackRoleArn: feedbackRole.roleArn,
                successFeedbackSampleRate: '25',
                failureFeedbackRoleArn: feedbackRole.roleArn,
              },
              // `http/s` is the canonical CFn/CDK spelling of the protocol; SNS accepts it only as
              // the `HTTP` attribute prefix.
              {
                protocol: 'http/s',
                successFeedbackRoleArn: feedbackRole.roleArn,
                successFeedbackSampleRate: '35',
                failureFeedbackRoleArn: feedbackRole.roleArn,
              },
            ],
          }),
    });

    const topic = new sns.Topic(this, 'EventTopic', {
      topicName: 'cdkd-sns-sqs-test-topic',
    });

    const dlq = new sqs.Queue(this, 'DeadLetterQueue', {
      queueName: 'cdkd-sns-sqs-test-dlq',
      retentionPeriod: cdk.Duration.days(14),
      redriveAllowPolicy: {
        redrivePermission: sqs.RedrivePermission.ALLOW_ALL,
      },
    });

    const subscriptionDlq = new sqs.Queue(this, 'SubscriptionDlq', {
      queueName: 'cdkd-sns-sqs-test-sub-dlq',
      retentionPeriod: cdk.Duration.days(14),
    });

    const primaryQueue = new sqs.Queue(this, 'PrimaryQueue', {
      queueName: 'cdkd-sns-sqs-test-primary',
      visibilityTimeout: cdk.Duration.seconds(30),
      deadLetterQueue: {
        queue: dlq,
        maxReceiveCount: 3,
      },
    });

    const secondaryQueue = new sqs.Queue(this, 'SecondaryQueue', {
      queueName: 'cdkd-sns-sqs-test-secondary',
      visibilityTimeout: cdk.Duration.seconds(60),
    });

    topic.addSubscription(
      new subscriptions.SqsSubscription(primaryQueue, {
        rawMessageDelivery: true,
      })
    );

    topic.addSubscription(
      new subscriptions.SqsSubscription(secondaryQueue, {
        deadLetterQueue: subscriptionDlq,
        filterPolicy: {
          eventType: sns.SubscriptionFilter.stringFilter({
            allowlist: ['important'],
          }),
        },
      })
    );

    const fifoTopic = new sns.Topic(this, 'FifoTopic', {
      topicName: `cdkd-sns-sqs-test-fifo-${this.account}.fifo`,
      fifo: true,
      contentBasedDeduplication: true,
    });

    const fifoQueue = new sqs.Queue(this, 'FifoQueue', {
      queueName: `cdkd-sns-sqs-test-fifo-${this.account}.fifo`,
      fifo: true,
      contentBasedDeduplication: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    fifoTopic.addSubscription(new subscriptions.SqsSubscription(fifoQueue));

    const processor = new lambda.Function(this, 'Processor', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(`
        exports.handler = async (event) => {
          for (const record of event.Records) {
            console.log('Processing:', record.body);
          }
          return { statusCode: 200, processed: event.Records.length };
        };
      `),
    });

    processor.addEventSource(
      new eventsources.SqsEventSource(primaryQueue, {
        batchSize: 5,
      })
    );

    topic.addSubscription(new subscriptions.LambdaSubscription(processor));

    new sns.TopicPolicy(this, 'TopicPolicy', {
      topics: [topic],
      policyDocument: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            actions: ['sns:Publish'],
            principals: [new iam.ServicePrincipal('events.amazonaws.com')],
            resources: [topic.topicArn],
          }),
        ],
      }),
    });

    // Topics are created outside the stack (by verify.sh) so their policy can still be read after
    // destroy.
    if (process.env.CDKD_TEST_POLICY_TOPICS === 'true') {
      const policyTopics = ['cdkd-sns-sqs-test-policy-a', 'cdkd-sns-sqs-test-policy-b'].map(
        (name, i) =>
          sns.Topic.fromTopicArn(
            this,
            `PolicyTopic${i}`,
            this.formatArn({ service: 'sns', resource: name })
          )
      );
      const named = removal ? policyTopics.slice(0, 1) : policyTopics;
      new sns.TopicPolicy(this, 'MultiTopicPolicy', {
        topics: named,
        policyDocument: new iam.PolicyDocument({
          statements: [
            // SNS rejects a statement listing several topic ARNs, and every topic gets the same
            // document, hence `Resource: '*'`.
            new iam.PolicyStatement({
              sid: 'CdkdIssue4610',
              // The removal phase also changes the document, so verify.sh can see the kept topic
              // was re-written.
              actions: removal ? ['sns:Publish', 'sns:GetTopicAttributes'] : ['sns:Publish'],
              principals: [new iam.ServicePrincipal('events.amazonaws.com')],
              resources: ['*'],
            }),
          ],
        }),
      });
    }

    if (process.env.CDKD_TEST_FAILING_TOPIC_POLICY === 'true') {
      const topicArn = (name: string): string => this.formatArn({ service: 'sns', resource: name });
      new sns.CfnTopicPolicy(this, 'FailingTopicPolicy', {
        topics: [
          topicArn('cdkd-sns-sqs-test-orphan-c'),
          topicArn('cdkd-sns-sqs-test-orphan-d'),
          // No such topic: SetTopicAttributes fails after C and D were written.
          topicArn('cdkd-sns-sqs-test-orphan-missing'),
        ],
        policyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'CdkdIssue4612',
              Effect: 'Allow',
              Principal: { Service: 'events.amazonaws.com' },
              Action: 'sns:Publish',
              Resource: '*',
            },
          ],
        },
      });
    }

    new cdk.CfnOutput(this, 'TopicArn', { value: topic.topicArn });
    new cdk.CfnOutput(this, 'PrimaryQueueUrl', { value: primaryQueue.queueUrl });
    new cdk.CfnOutput(this, 'SecondaryQueueUrl', { value: secondaryQueue.queueUrl });
    new cdk.CfnOutput(this, 'DlqUrl', { value: dlq.queueUrl });
    new cdk.CfnOutput(this, 'ProcessorFunctionName', { value: processor.functionName });
    new cdk.CfnOutput(this, 'FifoQueueUrl', { value: fifoQueue.queueUrl });
    new cdk.CfnOutput(this, 'FifoTopicArn', { value: fifoTopic.topicArn });
  }
}
