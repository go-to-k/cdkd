import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as events from 'aws-cdk-lib/aws-events';

export class ReplacementFanoutStack extends cdk.Stack {
  static readonly DEPENDENT_COUNT = 10;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = this.node.tryGetContext('phase') === 'b' ? 'b' : 'a';

    const topic = new sns.Topic(this, 'BaseTopic', {
      topicName: `cdkd-replacement-fanout-${this.region}-${phase}`,
    });

    for (let i = 0; i < ReplacementFanoutStack.DEPENDENT_COUNT; i++) {
      const param = new ssm.StringParameter(this, `Dependent${i}`, {
        stringValue: `arn=${topic.topicArn}|idx=${i}`,
      });
      new cdk.CfnOutput(this, `Dependent${i}Name`, { value: param.parameterName });
    }

    // Value must both change with phase and read the replaced topic.
    const ownChange = new ssm.StringParameter(this, 'OwnChangeDependent', {
      stringValue: `arn=${topic.topicArn}|phase=${phase}`,
    });
    new cdk.CfnOutput(this, 'OwnChangeDependentName', { value: ownChange.parameterName });

    // EventPattern must both change with phase and read the replaced topic.
    new events.CfnRule(this, 'OwnChangeObjectDependent', {
      state: 'DISABLED',
      eventPattern: {
        source: ['cdkd.replacement-fanout'],
        detail: { arn: [topic.topicArn], phase: [phase] },
      },
    });

    const topicPolicy = new sns.TopicPolicy(this, 'BaseTopicPolicy', {
      topics: [topic],
    });
    topicPolicy.document.addStatements(
      new cdk.aws_iam.PolicyStatement({
        sid: 'AllowPublishFromAccount',
        actions: ['sns:Publish'],
        principals: [new cdk.aws_iam.AccountRootPrincipal()],
        resources: [topic.topicArn],
      })
    );

    new cdk.CfnOutput(this, 'BaseTopicArn', { value: topic.topicArn });
    new cdk.CfnOutput(this, 'BaseTopicName', {
      value: `cdkd-replacement-fanout-${this.region}-${phase}`,
    });
    new cdk.CfnOutput(this, 'DependentCount', {
      value: String(ReplacementFanoutStack.DEPENDENT_COUNT),
    });
  }
}
