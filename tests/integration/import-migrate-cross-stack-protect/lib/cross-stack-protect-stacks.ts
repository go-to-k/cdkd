import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

interface PairProps extends cdk.StackProps {
  order: 'A' | 'B' | 'C';
}

export class ProducerStack extends cdk.Stack {
  readonly queue: sqs.Queue;

  constructor(scope: Construct, id: string, props: PairProps) {
    super(scope, id, props);
    if (props.order === 'C') new cdk.CfnParameter(this, 'Unbound', { type: 'String' });
    this.queue = new sqs.Queue(this, 'MigQueue', {
      queueName: `cdkd-integ-migxs-${props.order.toLowerCase()}-${this.region}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  }
}

export class ConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: PairProps & { queue: sqs.Queue }) {
    super(scope, id, props);
    // A cross-stack token: CDK emits an Export on the producer and Fn::ImportValue here.
    new ssm.StringParameter(this, 'MigParam', {
      parameterName: `/cdkd-integ/migxs/${props.order.toLowerCase()}/queue-url`,
      stringValue: props.queue.queueUrl,
    });
  }
}

/** Pair D (#9170): the queue and its Export live in a nested stack of the producer. */
export class NestedProducerStack extends cdk.Stack {
  static readonly EXPORT_NAME = 'CdkdMigXsDQueueUrl';

  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const inner = new cdk.NestedStack(this, 'Inner');
    const queue = new sqs.Queue(inner, 'MigQueue', {
      queueName: `cdkd-integ-migxs-d-${this.region}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new cdk.CfnOutput(inner, 'QueueUrlExport', {
      value: queue.queueUrl,
      exportName: NestedProducerStack.EXPORT_NAME,
    });
  }
}

export class NestedConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    new ssm.StringParameter(this, 'MigParam', {
      parameterName: '/cdkd-integ/migxs/d/queue-url',
      stringValue: cdk.Fn.importValue(NestedProducerStack.EXPORT_NAME),
    });
  }
}
