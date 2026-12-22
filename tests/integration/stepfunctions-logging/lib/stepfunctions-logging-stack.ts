import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';

export class StepfunctionsLoggingStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removeConfigs = process.env.CDKD_TEST_UPDATE === 'true';
    // Role and log group only, so the trust policy settles before the log-delivery grants are
    // written.
    const roleOnly = process.env.CDKD_TEST_STAGE === 'role-only';

    const logGroup = new logs.LogGroup(this, 'SfnLogGroup', {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const role = new iam.Role(this, 'ExpressRole', {
      assumedBy: new iam.ServicePrincipal('states.amazonaws.com'),
    });

    if (roleOnly) {
      new cdk.CfnOutput(this, 'ExecutionRoleArn', { value: role.roleArn });
      return;
    }

    const sm = new sfn.StateMachine(this, 'Express', {
      role,
      stateMachineType: sfn.StateMachineType.EXPRESS,
      definitionBody: sfn.DefinitionBody.fromChainable(
        new sfn.Pass(this, 'PassIt', {
          result: sfn.Result.fromString(removeConfigs ? 'done-removed' : 'done'),
        })
      ),
      tracingEnabled: removeConfigs ? undefined : true,
      logs: removeConfigs
        ? undefined
        : {
            destination: logGroup,
            level: sfn.LogLevel.ALL,
            includeExecutionData: true,
          },
    });

    new cdk.CfnOutput(this, 'ExecutionRoleArn', { value: role.roleArn });
    new cdk.CfnOutput(this, 'StateMachineArn', { value: sm.stateMachineArn });
  }
}
