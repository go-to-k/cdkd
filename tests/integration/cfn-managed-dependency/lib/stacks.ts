import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

export class QueueProducer extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props: cdk.StackProps & { exportName: string; rev: string }
  ) {
    super(scope, id, props);
    // No queue name: a second copy of this stack deploys without a conflict.
    const queue = new sqs.Queue(this, 'Queue', {
      visibilityTimeout: cdk.Duration.seconds(30 + Number(props.rev)),
    });
    new cdk.CfnOutput(this, 'QueueArn', { value: queue.queueArn, exportName: props.exportName });
  }
}

export class QueueConsumer extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props: cdk.StackProps & { importName: string; parameterName: string }
  ) {
    super(scope, id, props);
    new ssm.CfnParameter(this, 'Imported', {
      type: 'String',
      name: props.parameterName,
      value: cdk.Fn.importValue(props.importName),
    });
  }
}

export class FixedNameProducer extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    // A fixed name: cdkd's own deploy of this stack fails on it and is rolled back.
    const topic = new sns.Topic(this, 'Topic', { topicName: 'cdkd-cfn-managed-dependency' });
    new cdk.CfnOutput(this, 'TopicArn', {
      value: topic.topicArn,
      exportName: 'CdkdCfnDepNamedTopic',
    });
    new cdk.CfnOutput(this, 'Msg', { value: 'from-cloudformation' });
  }
}

export class FixedNameConsumer extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    new ssm.CfnParameter(this, 'Imported', {
      type: 'String',
      name: '/cdkd/cfn-managed-dependency/named-topic',
      value: cdk.Fn.importValue('CdkdCfnDepNamedTopic'),
    });
    const read = new ssm.CfnParameter(this, 'Read', {
      type: 'String',
      name: '/cdkd/cfn-managed-dependency/named-msg',
      value: 'replaced-below',
    });
    read.addPropertyOverride('Value', {
      'Fn::GetStackOutput': { StackName: 'CdkdCfnDepNamed', OutputName: 'Msg' },
    });
  }
}
