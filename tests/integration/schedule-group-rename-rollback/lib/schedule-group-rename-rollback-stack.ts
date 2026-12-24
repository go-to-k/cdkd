import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as targets from 'aws-cdk-lib/aws-scheduler-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';

export class ScheduleGroupRenameRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const queue = new sqs.Queue(this, 'Queue', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const group = new scheduler.ScheduleGroup(this, 'Group', {
      scheduleGroupName: update ? 'cdkd-sgrr-g2' : 'cdkd-sgrr-g1',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const schedule = new scheduler.Schedule(this, 'Schedule', {
      scheduleName: 'cdkd-sgrr-schedule',
      scheduleGroup: group,
      schedule: scheduler.ScheduleExpression.rate(cdk.Duration.hours(1)),
      target: new targets.SqsSendMessage(queue),
    });

    if (process.env.CDKD_TEST_GROUP_FROM_ARN === 'true') {
      // The plan knows a group's new name but not its new ARN, so only the deploy can refuse this.
      (schedule.node.defaultChild as scheduler.CfnSchedule).groupName = cdk.Fn.select(
        1,
        cdk.Fn.split('/', group.scheduleGroupArn)
      );
    }

    if (process.env.CDKD_TEST_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        // Out of range on purpose (max 1209600) so AWS refuses the create.
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(schedule);
    }
  }
}
