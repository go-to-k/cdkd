import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export const TOPIC_ARN_EXPORT = 'CdkdNoEchoNamedProducerTopicArn';

/** covers: AWS::SNS::Topic, AWS::SNS::Subscription, AWS::SQS::Queue */
export class NoEchoNamedProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const name = new cdk.CfnParameter(this, 'TopicNameValue', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_NOECHO_PRODUCER_NAME'] ?? 'cdkd-test-noecho-producer-unset',
    });

    const topic = new sns.CfnTopic(this, 'Topic', { topicName: name.valueAsString });

    const queue = new sqs.Queue(this, 'Queue', {
      queueName: process.env['CDKD_TEST_NOECHO_PRODUCER_QUEUE'] ?? 'cdkd-test-noecho-producer-q-unset',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new sns.CfnSubscription(this, 'Sub', {
      topicArn: topic.attrTopicArn,
      protocol: 'sqs',
      endpoint: queue.queueArn,
      rawMessageDelivery: process.env['CDKD_TEST_UPDATE'] === 'true',
    });

    new cdk.CfnOutput(this, 'TopicArnOut', {
      value: topic.ref,
      exportName: TOPIC_ARN_EXPORT,
    });
    new cdk.CfnOutput(this, 'NameOut', { value: name.valueAsString });
  }
}

/**
 * No resource reads the parameter: one that does takes every deploy off the no-change path.
 * covers: AWS::SQS::Queue
 */
export class NoEchoOutputOnlyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const value = new cdk.CfnParameter(this, 'OutputValue', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_NOECHO_PRODUCER_NAME'] ?? 'cdkd-test-noecho-producer-unset',
    });
    new sqs.Queue(this, 'Queue', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    new cdk.CfnOutput(this, 'NameOut', { value: value.valueAsString });
  }
}

/**
 * Its output puts text around the other stack's value; no resource reads it.
 * covers: AWS::SQS::Queue
 */
export class NoEchoMiddleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps & { producerName: string }) {
    super(scope, id, props);
    new sqs.Queue(this, 'Queue', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    new cdk.CfnOutput(this, 'UrlOut', {
      value: cdk.Fn.join('', ['name=', stackOutput(props.producerName, 'NameOut')]),
    });
  }
}

function stackOutput(stackName: string, outputName: string): string {
  return cdk.Token.asString({
    'Fn::GetStackOutput': { StackName: stackName, OutputName: outputName },
  });
}

/**
 * Must deploy after the producer in a separate `cdkd deploy`, so the import reads the persisted
 * exports index.
 * covers: AWS::SSM::Parameter
 */
export class NoEchoNamedConsumerStack extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props: cdk.StackProps & { producerName: string; middleName: string }
  ) {
    super(scope, id, props);
    new ssm.CfnParameter(this, 'ImportedArn', {
      name:
        process.env['CDKD_TEST_NOECHO_PRODUCER_PARAM'] ?? '/cdkd-test/noecho-producer/unset',
      type: 'String',
      value: cdk.Fn.importValue(TOPIC_ARN_EXPORT),
    });
    const reader = process.env['CDKD_TEST_NOECHO_READER'];
    if (reader) {
      const prefix =
        process.env['CDKD_TEST_NOECHO_PRODUCER_PARAM'] ?? '/cdkd-test/noecho-producer/unset';
      const own = new cdk.CfnParameter(this, 'OwnValue', {
        type: 'String',
        noEcho: true,
        default: process.env['CDKD_TEST_NOECHO_PRODUCER_NAME'] ?? 'cdkd-test-noecho-producer-unset',
      });
      new ssm.CfnParameter(this, 'NameReader', {
        name: `${prefix}/name`,
        type: 'String',
        description: reader,
        value: stackOutput(props.producerName, 'NameOut'),
      });
      new ssm.CfnParameter(this, 'UrlReader', {
        name: `${prefix}/url`,
        type: 'String',
        value: stackOutput(props.middleName, 'UrlOut'),
      });
      new ssm.CfnParameter(this, 'EncodedReader', {
        name: `${prefix}/encoded`,
        type: 'String',
        value: cdk.Fn.base64(
          cdk.Fn.join('', ['name=', stackOutput(props.producerName, 'NameOut')])
        ),
      });
      const lead = new ssm.CfnParameter(this, 'LeadReader', {
        name: `${prefix}/lead`,
        type: 'String',
        value: cdk.Fn.join('', [
          process.env['CDKD_TEST_NOECHO_LEAD'] ?? 'old=',
          stackOutput(props.producerName, 'NameOut'),
        ]),
      });
      if (process.env['CDKD_TEST_NOECHO_FAIL'] === 'true') {
        // SQS refuses this retention period, after the lead reader was updated.
        const refused = new sqs.CfnQueue(this, 'Refused', { messageRetentionPeriod: 99_999_999 });
        refused.addDependency(lead);
      }
      new ssm.CfnParameter(this, 'BothReader', {
        name: `${prefix}/both`,
        type: 'String',
        description: own.valueAsString,
        value: stackOutput(props.producerName, 'NameOut'),
      });
    }
  }
}
