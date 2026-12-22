import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::Events::Rule
 * covers: AWS::SQS::Queue
 */
export class EventbridgeInputTransformerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const queue = new sqs.Queue(this, 'TargetQ', {
      queueName: 'cdkd-eb-transform-q',
      retentionPeriod: cdk.Duration.hours(1),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const rule = new events.Rule(this, 'Rule', {
      ruleName: 'cdkd-eb-transform-rule',
      eventPattern: {
        source: ['cdkd.bughunt'],
        detailType: ['order'],
      },
    });

    const updating = process.env.CDKD_TEST_UPDATE === 'true';

    const message = updating
      ? events.RuleTargetInput.fromObject({
          transformed: true,
          version: 2,
          orderId: events.EventField.fromPath('$.detail.orderId'),
          src: events.EventField.fromPath('$.source'),
        })
      : events.RuleTargetInput.fromObject({
          transformed: true,
          orderId: events.EventField.fromPath('$.detail.orderId'),
          src: events.EventField.fromPath('$.source'),
        });

    rule.addTarget(new targets.SqsQueue(queue, { message }));

    new cdk.CfnOutput(this, 'QueueUrl', { value: queue.queueUrl });
    new cdk.CfnOutput(this, 'RuleName', { value: rule.ruleName });
  }
}
