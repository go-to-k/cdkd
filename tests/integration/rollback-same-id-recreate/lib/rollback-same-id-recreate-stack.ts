import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * A log stream, not a metric filter: the INFREQUENT_ACCESS log class supports no metric filters.
 * covers: AWS::DynamoDB::Table
 * covers: AWS::Logs::LogGroup
 * covers: AWS::Logs::LogStream
 */
export class RollbackSameIdRecreateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-same-id-recreate');

    const key = process.env.TABLE_KEY ?? 'pk';
    const table = new dynamodb.Table(this, 'Table', {
      tableName: `${this.stackName}-table`,
      partitionKey: { name: key, type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const logGroupClass =
      process.env.LOG_CLASS === 'INFREQUENT_ACCESS'
        ? logs.LogGroupClass.INFREQUENT_ACCESS
        : logs.LogGroupClass.STANDARD;
    const logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: `/cdkd-integ/${this.stackName}`,
      logGroupClass,
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const stream = new logs.LogStream(this, 'LogStream', {
      logGroup,
      logStreamName: 'cdkd-integ-stream',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    if (process.env.INJECT_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(table, logGroup, stream);
    }
  }
}
