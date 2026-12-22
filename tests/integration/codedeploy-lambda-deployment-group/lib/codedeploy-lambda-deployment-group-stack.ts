import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as codedeploy from 'aws-cdk-lib/aws-codedeploy';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

export class CodedeployLambdaDeploymentGroupStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE;
    const codeVersion = !update ? 'v1' : update === 'true' ? 'v2' : update;
    const hookStatus = process.env.CDKD_TEST_HOOK === 'fail' ? 'Failed' : 'Succeeded';

    const fn = new lambda.Function(this, 'Fn', {
      functionName: 'cdkd-codedeploy-canary-fn',
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        `exports.handler = async () => ({ version: '${codeVersion}' });`
      ),
    });

    const alias = new lambda.Alias(this, 'Alias', {
      aliasName: 'live',
      version: fn.currentVersion,
    });

    const application = new codedeploy.LambdaApplication(this, 'Application', {
      applicationName: 'cdkd-codedeploy-integ-app',
    });

    const preHook = new lambda.Function(this, 'PreTrafficHook', {
      functionName: 'cdkd-codedeploy-canary-hook',
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        [
          "const { CodeDeployClient, PutLifecycleEventHookExecutionStatusCommand } = require('@aws-sdk/client-codedeploy');",
          'exports.handler = async (event) => {',
          '  await new CodeDeployClient({}).send(new PutLifecycleEventHookExecutionStatusCommand({',
          '    deploymentId: event.DeploymentId,',
          '    lifecycleEventHookExecutionId: event.LifecycleEventHookExecutionId,',
          `    status: '${hookStatus}',`,
          '  }));',
          '};',
        ].join('\n')
      ),
    });

    // Must be created after the alias, so the deploy fails only once the alias's CodeDeploy shift
    // has succeeded.
    if (process.env.CDKD_TEST_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: 'cdkd-codedeploy-canary-failing-queue',
        messageRetentionPeriod: 9999999,
      });
      failing.addDependency(alias.node.defaultChild as cdk.CfnResource);
    }

    // Two alarms make CDK declare two rollback events; CodeDeploy reads both lists back in its own
    // order.
    const alarms = ['ErrorsAlarm', 'ThrottlesAlarm'].map(
      (id, i) =>
        new cloudwatch.Alarm(this, id, {
          metric: i === 0 ? alias.metricErrors() : alias.metricThrottles(),
          threshold: 1000000,
          evaluationPeriods: 1,
        })
    );

    new codedeploy.LambdaDeploymentGroup(this, 'DeploymentGroup', {
      application,
      alias,
      alarms,
      preHook,
      deploymentGroupName: 'cdkd-codedeploy-integ-dg',
      deploymentConfig: codedeploy.LambdaDeploymentConfig.CANARY_10PERCENT_5MINUTES,
    });
  }
}
