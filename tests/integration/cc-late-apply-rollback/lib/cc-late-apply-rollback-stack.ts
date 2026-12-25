import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as emrserverless from 'aws-cdk-lib/aws-emrserverless';
import * as msk from 'aws-cdk-lib/aws-msk';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::SSM::MaintenanceWindow
 * covers: AWS::SSM::MaintenanceWindowTask
 * covers: AWS::SQS::Queue
 * covers: AWS::EMRServerless::Application
 * covers: AWS::MSK::Configuration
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
    // AWS reads each element back with `configurations: []`, which this template leaves out.
    const app = new emrserverless.CfnApplication(this, 'App', {
      name: `${this.stackName}-app`,
      type: 'SPARK',
      releaseLabel: 'emr-7.0.0',
      runtimeConfiguration: [
        {
          classification: 'spark-defaults',
          properties: { 'spark.executor.cores': phase === 'fail' ? '4' : '2' },
        },
      ],
    });

    // AWS keeps the first revision's description at the top level of its reads.
    const config = new msk.CfnConfiguration(this, 'Config', {
      name: `${this.stackName}-config`,
      serverProperties: 'auto.create.topics.enable=false',
      ...(!phase.startsWith('nodesc') && {
        description: phase === 'fail' ? 'config changed' : 'config base',
      }),
    });

    if (phase === 'taskfail') {
      const bad = new sqs.CfnQueue(this, 'Bad', { messageRetentionPeriod: 1 });
      bad.addDependency(task);
    }

    if (phase === 'fail' || phase === 'fail2' || phase === 'nodescfail') {
      // Out of range on purpose (60..1209600): the deploy must fail after Mw's update completes.
      const bad = new sqs.CfnQueue(this, 'Bad', { messageRetentionPeriod: 1 });
      bad.addDependency(mw);
      bad.addDependency(app);
      bad.addDependency(config);
    }
  }
}
