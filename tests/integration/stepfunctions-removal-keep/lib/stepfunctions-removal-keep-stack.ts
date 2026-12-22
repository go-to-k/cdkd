import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * The L2 has all three configs in every phase so grants and key policy never change; phases edit
 * only the L1.
 * covers: AWS::StepFunctions::StateMachine
 */
export class StepfunctionsRemovalKeepStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const keepRollback = removal && process.env.CDKD_TEST_KEEP_ROLLBACK === 'true';
    const levelRemoval = !removal && process.env.CDKD_TEST_LEVEL_REMOVAL === 'true';

    const key = new kms.Key(this, 'KeepKey', {
      alias: 'alias/cdkd-stepfunctions-removal-keep',
      pendingWindow: cdk.Duration.days(7),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const logGroup = new logs.LogGroup(this, 'KeepLogGroup', {
      logGroupName: '/aws/vendedlogs/states/cdkd-stepfunctions-removal-keep',
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const sm = new sfn.StateMachine(this, 'KeepMachine', {
      stateMachineName: 'cdkd-stepfunctions-removal-keep',
      definitionBody: sfn.DefinitionBody.fromChainable(
        new sfn.Pass(this, 'PassIt', { result: sfn.Result.fromString(removal ? 'v2' : 'v1') })
      ),
      encryptionConfiguration: new sfn.CustomerManagedEncryptionConfiguration(
        key,
        cdk.Duration.seconds(300)
      ),
      logs: { destination: logGroup, level: sfn.LogLevel.ALL, includeExecutionData: true },
      tracingEnabled: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const cfn = sm.node.defaultChild as sfn.CfnStateMachine;
    if (keepRollback) {
      // An override merges into the L2's object, so unwanted members are deleted one by one.
      cfn.addPropertyOverride('EncryptionConfiguration.Type', 'AWS_OWNED_KEY');
      cfn.addPropertyDeletionOverride('EncryptionConfiguration.KmsKeyId');
      cfn.addPropertyDeletionOverride('EncryptionConfiguration.KmsDataKeyReusePeriodSeconds');
      cfn.addPropertyOverride('LoggingConfiguration.Level', 'OFF');
      cfn.addPropertyOverride('LoggingConfiguration.IncludeExecutionData', false);
      cfn.addPropertyDeletionOverride('LoggingConfiguration.Destinations');
      cfn.addPropertyOverride('TracingConfiguration.Enabled', false);
      // Invalid on purpose (SQS minimum retention is 60 s): it fails after the state machine
      // update, forcing rollback.
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
      doomed.node.addDependency(sm);
    } else if (removal) {
      cfn.addPropertyDeletionOverride('EncryptionConfiguration');
      cfn.addPropertyDeletionOverride('LoggingConfiguration');
      cfn.addPropertyDeletionOverride('TracingConfiguration');
    } else if (levelRemoval) {
      cfn.addPropertyDeletionOverride('LoggingConfiguration.Level');
      const levelLess = new sfn.StateMachine(this, 'LevelLessMachine', {
        stateMachineName: 'cdkd-stepfunctions-removal-keep-levelless',
        definitionBody: sfn.DefinitionBody.fromChainable(new sfn.Pass(this, 'LevelLessPass')),
        logs: { destination: logGroup, level: sfn.LogLevel.ALL, includeExecutionData: true },
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      (levelLess.node.defaultChild as sfn.CfnStateMachine).addPropertyDeletionOverride(
        'LoggingConfiguration.Level'
      );
    }

    new cdk.CfnOutput(this, 'StateMachineArn', { value: sm.stateMachineArn });
    new cdk.CfnOutput(this, 'KeyArn', { value: key.keyArn });
  }
}
