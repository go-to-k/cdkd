import * as cdk from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

export class UpdateDeletedOutsideStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = new Set((process.env['CDKD_TEST_UPDATE'] ?? '').split(',').filter(Boolean));

    let target: sqs.Queue | undefined;
    if (!modes.has('removed')) {
      target = new sqs.Queue(this, 'Target', {
        visibilityTimeout: cdk.Duration.seconds(modes.has('update') ? 60 : 30),
      });
      // verify.sh reads records and greps output by these fixed logical ids.
      (target.node.defaultChild as sqs.CfnQueue).overrideLogicalId('Target');
      const group = new logs.CfnLogGroup(this, 'Group', {
        logGroupName: `/apps/${this.stackName}`,
        retentionInDays: 3,
      });
      new ssm.CfnParameter(this, 'ArnReference', {
        name: `/cdkd-integ/${this.stackName}/arn`,
        type: 'String',
        value: group.attrArn,
      });
    }
    // Both providers mark a property before they send it; only the stream's has a transition read.
    if (!modes.has('marked-removed')) {
      new cdk.CfnResource(this, 'Stream', {
        type: 'AWS::Kinesis::Stream',
        properties: {
          Name: `${this.stackName}-stream`,
          StreamModeDetails: { StreamMode: 'ON_DEMAND' },
          RetentionPeriodHours: modes.has('stream') ? 48 : 24,
        },
      });
      new cdk.CfnResource(this, 'Bucket', {
        type: 'AWS::S3Tables::TableBucket',
        properties: {
          TableBucketName: `${this.stackName.toLowerCase()}-${this.account}${process.env['CDKD_TEST_TABLE_SUFFIX'] ?? ''}`,
          UnreferencedFileRemoval: {
            Status: 'Enabled',
            UnreferencedDays: 5,
            NoncurrentDays: modes.has('bucket') ? 11 : 10,
          },
        },
      });
    }
    const reader = new sqs.Queue(this, 'Reader', {
      ...(target ? { deadLetterQueue: { queue: target, maxReceiveCount: 3 } } : {}),
    });
    (reader.node.defaultChild as sqs.CfnQueue).overrideLogicalId('Reader');
    const pointer = new ssm.StringParameter(this, 'Pointer', {
      // Fixed name so verify.sh's sweep finds it without the state file.
      parameterName: `/cdkd-integ/${this.stackName}/pointer`,
      stringValue: target ? target.queueUrl : 'none',
    });
    (pointer.node.defaultChild as ssm.CfnParameter).overrideLogicalId('Pointer');
    const survivor = new sqs.Queue(this, 'Survivor');
    (survivor.node.defaultChild as sqs.CfnQueue).overrideLogicalId('Survivor');
  }
}
