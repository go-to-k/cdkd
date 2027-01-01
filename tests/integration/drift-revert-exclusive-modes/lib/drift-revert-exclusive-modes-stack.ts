import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * One resource per mode that hides or clears another setting, and a role trusted by several
 * services. `CDKD_TEST_UPDATE` changes an unrelated property of each.
 *
 * covers: AWS::DynamoDB::Table
 * covers: AWS::Kinesis::Stream
 * covers: AWS::SQS::Queue
 * covers: AWS::Events::Rule
 * covers: AWS::CloudWatch::Alarm
 * covers: AWS::IAM::Role
 */
export class DriftRevertExclusiveModesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const rev = process.env.CDKD_TEST_UPDATE === 'true' ? 'v2' : 'v1';
    const isV2 = rev === 'v2';
    const name = (suffix: string): string => `${this.stackName}-${suffix}`;

    const table = new dynamodb.Table(this, 'Table', {
      tableName: name('table'),
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      readCapacity: 2,
      writeCapacity: 1,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(table).add('rev', rev);

    for (const [key, streamMode] of [
      ['Provisioned', kinesis.StreamMode.PROVISIONED],
      ['OnDemand', kinesis.StreamMode.ON_DEMAND],
    ] as const) {
      const stream = new kinesis.Stream(this, `${key}Stream`, {
        streamName: `${process.env['STREAM_PREFIX'] ?? this.stackName}-${key}`,
        streamMode,
        shardCount: streamMode === kinesis.StreamMode.PROVISIONED ? 1 : undefined,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      cdk.Tags.of(stream).add('rev', rev);
    }

    new sqs.Queue(this, 'Queue', {
      queueName: name('queue'),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      visibilityTimeout: cdk.Duration.seconds(isV2 ? 32 : 31),
    });
    new events.CfnRule(this, 'ScheduleRule', {
      name: name('schedule'),
      description: rev,
      scheduleExpression: 'rate(1 day)',
      state: 'DISABLED',
    });
    new events.CfnRule(this, 'PatternRule', {
      name: name('pattern'),
      description: rev,
      eventPattern: { source: ['my.app'] },
      state: 'DISABLED',
    });
    new cloudwatch.CfnAlarm(this, 'Alarm', {
      alarmName: name('alarm'),
      alarmDescription: rev,
      namespace: 'Cdkd/Integ',
      metricName: 'M',
      period: 60,
      statistic: 'Sum',
      threshold: 5,
      evaluationPeriods: 1,
      comparisonOperator: 'GreaterThanThreshold',
    });
    new iam.CfnRole(this, 'Role', {
      roleName: name('role'),
      description: rev,
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Action: 'sts:AssumeRole',
            Principal: {
              Service: ['lambda', 'states', 'appsync', 'codebuild', 'kinesis', 'events'].map(
                (service) => `${service}.amazonaws.com`
              ),
            },
          },
        ],
      },
    });
  }
}
