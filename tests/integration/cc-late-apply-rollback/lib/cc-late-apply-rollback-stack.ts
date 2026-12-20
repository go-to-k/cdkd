import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * A Cloud Control update whose read-back still showed the old values while AWS
 * applied the new ones later (go-to-k/cdkd#8098). The fixed binary records
 * such properties in the state record's `unsettledProperties` beside the kept
 * values; a later Cloud Control update re-sends them and a rollback reverts
 * the record even when it equals the pre-deploy one.
 *
 * The AWS read lag cannot be forced, so verify.sh SEEDS the record the fixed
 * binary writes after a lagged read.
 *
 * The context key `phase` selects the declared values:
 * - `base`  : schedule SAT 02:00, duration 2, allowUnassociatedTargets false
 * - `fail`  : values B, plus a queue AWS refuses (the deploy fails after the
 *             window's update completed)
 * - `fail2` : values C, plus the same refused queue
 * - `nodesc`: the base values without a description (go-to-k/cdkd#8464:
 *             a removal of an unsettled property)
 * - `nodescfail`: `nodesc` plus the refused queue (go-to-k/cdkd#8493: the
 *             rollback re-adds the description the forward update removed)
 * - `taskfail`: the base values, the task's run-command parameters gaining a
 *             `Comment` only this phase declares, plus the refused queue
 *             (go-to-k/cdkd#8726: the rollback removes that member)
 *
 * Every phase also declares a Cloud Control-routed maintenance window task
 * with a nested `TaskInvocationParameters` block.
 *
 * covers: AWS::SSM::MaintenanceWindow
 * covers: AWS::SSM::MaintenanceWindowTask
 * covers: AWS::SQS::Queue
 */
export class CcLateApplyRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = String(this.node.tryGetContext('phase') ?? 'base');

    const values = {
      base: {
        schedule: 'cron(0 2 ? * SAT *)',
        duration: 2,
        allowUnassociatedTargets: false,
        description: 'mw base',
      },
      fail: {
        schedule: 'cron(0 3 ? * SUN *)',
        duration: 3,
        allowUnassociatedTargets: true,
        description: 'mw changed',
      },
      fail2: {
        schedule: 'cron(0 4 ? * MON *)',
        duration: 4,
        allowUnassociatedTargets: true,
        description: 'mw third',
      },
      nodesc: {
        schedule: 'cron(0 2 ? * SAT *)',
        duration: 2,
        allowUnassociatedTargets: false,
      },
      nodescfail: {
        schedule: 'cron(0 2 ? * SAT *)',
        duration: 2,
        allowUnassociatedTargets: false,
      },
      taskfail: {
        schedule: 'cron(0 2 ? * SAT *)',
        duration: 2,
        allowUnassociatedTargets: false,
        description: 'mw base',
      },
    }[phase];
    if (values === undefined) {
      throw new Error(`unknown phase '${phase}' (base | fail | fail2 | nodesc | nodescfail | taskfail)`);
    }

    const mw = new ssm.CfnMaintenanceWindow(this, 'Mw', {
      name: `${this.stackName}-mw`,
      cutoff: 1,
      ...values,
    });

    // go-to-k/cdkd#8726: `Comment` is declared by the `taskfail` phase only.
    const task = new ssm.CfnMaintenanceWindowTask(this, 'Task', {
      windowId: mw.ref,
      taskArn: 'AWS-RunShellScript',
      taskType: 'RUN_COMMAND',
      priority: 1,
      maxConcurrency: '1',
      maxErrors: '1',
      targets: [{ key: 'InstanceIds', values: ['i-0123456789abcdef0'] }],
      taskInvocationParameters: {
        maintenanceWindowRunCommandParameters: {
          timeoutSeconds: 600,
          parameters: { commands: ['echo hi'] },
          ...(phase === 'taskfail' && { comment: 'forward-added' }),
        },
      },
    });
    if (phase === 'taskfail') {
      // The deploy fails after the task's update (the dependency) completed.
      const bad = new sqs.CfnQueue(this, 'Bad', { messageRetentionPeriod: 1 });
      bad.addDependency(task);
    }

    if (phase === 'fail' || phase === 'fail2' || phase === 'nodescfail') {
      // MessageRetentionPeriod must be 60..1209600; AWS refuses 1, so the
      // deploy fails after Mw's update (the dependency) completed.
      const bad = new sqs.CfnQueue(this, 'Bad', { messageRetentionPeriod: 1 });
      bad.addDependency(mw);
    }
  }
}
