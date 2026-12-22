import * as cdk from 'aws-cdk-lib';
import * as batch from 'aws-cdk-lib/aws-batch';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';

/**
 * The LambdaInvoke branch delays the DefaultPolicy so the role ages past the assume-role window;
 * keep it.
 */
export class StepfunctionsSyncManagedRuleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const jobQueue = batch.JobQueue.fromJobQueueArn(
      this,
      'Queue',
      `arn:${this.partition}:batch:${this.region}:${this.account}:job-queue/cdkd-integ-none`
    );
    const jobDefinition = batch.EcsJobDefinition.fromJobDefinitionArn(
      this,
      'JobDef',
      `arn:${this.partition}:batch:${this.region}:${this.account}:job-definition/cdkd-integ-none:1`
    );

    const fn = new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({ ok: true });'),
    });

    const parallel = new sfn.Parallel(this, 'Par');
    parallel.branch(new tasks.LambdaInvoke(this, 'Invoke', { lambdaFunction: fn }));
    parallel.branch(
      new tasks.BatchSubmitJob(this, 'Submit', {
        jobName: 'cdkd-integ',
        jobQueueArn: jobQueue.jobQueueArn,
        jobDefinitionArn: jobDefinition.jobDefinitionArn,
        integrationPattern: sfn.IntegrationPattern.RUN_JOB,
      })
    );

    new sfn.StateMachine(this, 'SyncMachine', {
      definitionBody: sfn.DefinitionBody.fromChainable(parallel),
    });
  }
}
