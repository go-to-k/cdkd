import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';

export class StackA extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const topic = new sns.Topic(this, 'ChainTopic', {
      displayName: 'cdkd-importvalue-chain head topic',
    });

    new cdk.CfnOutput(this, 'ChainTopicArnOutput', {
      value: topic.topicArn,
      exportName: 'ChainTopicArn',
      description:
        'Exported by Stack A; imported by Stack B via Fn::ImportValue. ' +
        'The head of the A -> B -> C import chain.',
    });
  }
}
