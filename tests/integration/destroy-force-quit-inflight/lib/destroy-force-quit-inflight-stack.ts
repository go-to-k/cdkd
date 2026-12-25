import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/** The table and stream deletes wait until AWS reports them gone, so a kill lands mid-delete. */
export class DestroyForceQuitInflightStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // CDKD_TEST_TABLE_KEY=pk2 changes the create-only key schema (the replacement arms).
    new ddb.Table(this, 'Table', {
      tableName: `${this.stackName}-table`,
      partitionKey: {
        name: process.env.CDKD_TEST_TABLE_KEY ?? 'pk',
        type: ddb.AttributeType.STRING,
      },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // CDKD_TEST_DROP_STREAM=true removes the stream from the template (the removal-cleanup arms).
    if (process.env.CDKD_TEST_DROP_STREAM !== 'true') {
      new kinesis.Stream(this, 'Stream', {
        streamName: `${this.stackName}-stream`,
        shardCount: 1,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
    }
    const queue = new sqs.Queue(this, 'Q', { queueName: `${this.stackName}-queue` });
    const role = new iam.Role(this, 'SchedRole', {
      roleName: `${this.stackName}-role`,
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com'),
    });
    queue.grantSendMessages(role);
    const group = new scheduler.CfnScheduleGroup(this, 'Group', { name: `${this.stackName}-grp` });
    new scheduler.CfnSchedule(this, 'Sched', {
      name: `${this.stackName}-sched`,
      groupName: group.ref,
      scheduleExpression: 'rate(1 day)',
      state: 'DISABLED',
      flexibleTimeWindow: { mode: 'OFF' },
      target: { arn: queue.queueArn, roleArn: role.roleArn, input: '{"a":1}' },
    });
  }
}
