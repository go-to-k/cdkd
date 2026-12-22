import * as cdk from 'aws-cdk-lib';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * covers: AWS::SQS::Queue
 * covers: AWS::SNS::Topic
 */
export class SqsFifoUnnamedStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const fifo = new sqs.Queue(this, 'Fifo', {
      fifo: true,
      visibilityTimeout: cdk.Duration.seconds(update ? 45 : 30),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (fifo.node.defaultChild as sqs.CfnQueue).overrideLogicalId('FifoQueue');

    const fifoString = new sqs.CfnQueue(this, 'FifoString');
    fifoString.addPropertyOverride('FifoQueue', 'TRUE');
    fifoString.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    fifoString.overrideLogicalId('FifoStringQueue');

    const standard = new sqs.Queue(this, 'Standard', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (standard.node.defaultChild as sqs.CfnQueue).overrideLogicalId('StandardQueue');

    const topic = new sns.CfnTopic(this, 'Topic', { fifoTopic: true });
    topic.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    topic.overrideLogicalId('FifoTopic');
  }
}
