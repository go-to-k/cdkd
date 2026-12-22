import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

interface FailedConsumerStackProps extends cdk.StackProps {
  /** SQS refuses the number 1. cdkd refuses text for a number before it sends anything. */
  refusedBy: 'sqs' | 'cdkd';
}

/** The parameter reads the import and is created, then the queue is refused. */
export class FailedConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: FailedConsumerStackProps) {
    super(scope, id, props);

    const param = new ssm.CfnParameter(this, 'ImportedArnParam', {
      name: `/cdkd-integ/import-value-strong-ref/${props.refusedBy}-consumer-bucket-arn`,
      type: 'String',
      value: cdk.Fn.importValue('IntegBucketArn'),
    });

    const refused = new sqs.CfnQueue(this, 'RefusedQueue', {
      messageRetentionPeriod:
        props.refusedBy === 'sqs' ? 1 : cdk.Token.asNumber(param.getAtt('Value')),
    });
    refused.addDependency(param);
  }
}
