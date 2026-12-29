import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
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

/**
 * A bus and a rule on it for each way they can be split over the stack tree. AWS refuses to delete
 * a bus that still has a rule. `moved` puts every rule on one new bus and drops the old buses.
 */
function addBuses(root: cdk.Stack, moved: boolean): void {
  const a = new cdk.NestedStack(root, 'BusA');
  const b = new cdk.NestedStack(root, 'BusB');
  const grand = new cdk.NestedStack(b, 'Grand');
  for (const stack of [a, b, grand]) {
    new sqs.Queue(stack, 'Anchor', { removalPolicy: cdk.RemovalPolicy.DESTROY });
  }
  const pairs: Record<string, [owner: cdk.Stack, user: cdk.Stack]> = {
    childroot: [a, root],
    siblings: [a, b],
    grandroot: [grand, root],
    childgrand: [a, grand],
    rootgrand: [root, grand],
    rootchild: [root, a],
  };
  const newBus = moved
    ? new events.CfnEventBus(root, 'NewBus', { name: 'cdkd-ncar-bus-new' }).ref
    : undefined;
  for (const [pair, [owner, user]] of Object.entries(pairs)) {
    const bus =
      newBus ??
      new events.CfnEventBus(owner, `Bus${pair}`, { name: `cdkd-ncar-bus-${pair}` }).ref;
    new events.CfnRule(user, `Rule${pair}`, {
      eventBusName: bus,
      eventPattern: { source: ['cdkd.ncar'] },
    });
  }
}

export class NestedCleanupAtRootStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const groups = new GroupStack(this, 'ChildA', update);
    new ScheduleStack(this, 'ChildB', groups.group);

    addBuses(this, process.env.CDKD_TEST_BUSES_MOVED === 'true');
  }
}
