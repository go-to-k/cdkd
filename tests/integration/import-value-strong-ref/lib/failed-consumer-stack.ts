import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/** The parameter reads the import and is created, then SQS refuses the queue. */
export class FailedConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const param = new ssm.StringParameter(this, 'ImportedArnParam', {
      parameterName: '/cdkd-integ/import-value-strong-ref/failed-consumer-bucket-arn',
      stringValue: cdk.Fn.importValue('IntegBucketArn'),
    });

    const refused = new sqs.CfnQueue(this, 'RefusedQueue', { messageRetentionPeriod: 1 });
    refused.node.addDependency(param);
  }
}
