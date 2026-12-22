import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as targets from 'aws-cdk-lib/aws-scheduler-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';

class GroupStack extends cdk.NestedStack {
  readonly group: scheduler.ScheduleGroup;

  constructor(scope: Construct, id: string, update: boolean) {
    super(scope, id);
    this.group = new scheduler.ScheduleGroup(this, 'Group', {
      scheduleGroupName: update ? 'cdkd-ncar-g2' : 'cdkd-ncar-g1',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  }
}

class ScheduleStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, group: scheduler.IScheduleGroup) {
    super(scope, id);
    const queue = new sqs.Queue(this, 'Target', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    new scheduler.Schedule(this, 'Schedule', {
      scheduleName: 'cdkd-ncar-schedule',
      scheduleGroup: group,
      schedule: scheduler.ScheduleExpression.rate(cdk.Duration.hours(1)),
      target: new targets.SqsSendMessage(queue),
    });
  }
}

export class NestedCleanupAtRootStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const groups = new GroupStack(this, 'ChildA', update);
    new ScheduleStack(this, 'ChildB', groups.group);
  }
}
