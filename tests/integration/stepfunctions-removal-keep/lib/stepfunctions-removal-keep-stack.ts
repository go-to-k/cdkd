import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * go-to-k/cdkd#7538: CloudFormation KEEPS a state machine's removed
 * `EncryptionConfiguration`, `LoggingConfiguration` and `TracingConfiguration`
 * (measured A/B: UPDATE_COMPLETE, a customer-managed key, logging level ALL
 * with its log group and tracing enabled all stayed). `UpdateStateMachine` is
 * patch-style, so cdkd now sends nothing for a removed one; pre-fix it sent
 * AWS_OWNED_KEY, level OFF and tracing disabled.
 *
 * covers: AWS::StepFunctions::StateMachine
 *
 * The L2 is built with all three configs in every phase, so the role's grants
 * and the key policy (log delivery) never change; each phase edits only the
 * state machine's own properties through the L1, isolating what the update
 * sends.
 *
 *   Phase 1: CUSTOMER_MANAGED_KMS_KEY, logging ALL + the log group, tracing on,
 *     Pass result `v1`.
 *   Phase 1b (CDKD_TEST_LEVEL_REMOVAL=true, go-to-k/cdkd#7712): only
 *     `LoggingConfiguration.Level` DELETED, the rest of the block kept; the
 *     level must reset to OFF, as CloudFormation's update does. Phase 1c
 *     redeploys the Phase 1 template, putting level ALL back for Phase 2.
 *     Phase 1b also CREATES a second, level-less machine (deleted by 1c).
 *   Phase 2 (CDKD_TEST_REMOVAL=true): the three properties DELETED from the
 *     template; the companion Pass result `v2` makes the update run.
 *   Phase 2r (also CDKD_TEST_KEEP_ROLLBACK=true): AWS_OWNED_KEY, logging OFF
 *     and tracing off DECLARED beside a queue SQS refuses (created after the
 *     state machine), so the deploy rolls back; the rollback must put back all
 *     three from the restored record's observed snapshot, which the record
 *     itself no longer names.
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
      // An override MERGES into the L2's object, so the members the declared
      // value must not carry are deleted one by one.
      cfn.addPropertyOverride('EncryptionConfiguration.Type', 'AWS_OWNED_KEY');
      cfn.addPropertyDeletionOverride('EncryptionConfiguration.KmsKeyId');
      cfn.addPropertyDeletionOverride('EncryptionConfiguration.KmsDataKeyReusePeriodSeconds');
      cfn.addPropertyOverride('LoggingConfiguration.Level', 'OFF');
      cfn.addPropertyOverride('LoggingConfiguration.IncludeExecutionData', false);
      cfn.addPropertyDeletionOverride('LoggingConfiguration.Destinations');
      cfn.addPropertyOverride('TracingConfiguration.Enabled', false);
      // Created after the state machine's update and refused by SQS (the
      // minimum retention is 60 s), so the deploy rolls the update back.
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
      doomed.node.addDependency(sm);
    } else if (removal) {
      cfn.addPropertyDeletionOverride('EncryptionConfiguration');
      cfn.addPropertyDeletionOverride('LoggingConfiguration');
      cfn.addPropertyDeletionOverride('TracingConfiguration');
    } else if (levelRemoval) {
      cfn.addPropertyDeletionOverride('LoggingConfiguration.Level');
      // Created level-less in this phase only: cdkd now sends the declared
      // block at level OFF on create too, the request shape this machine proves
      // AWS accepts (deleted again by Phase 1c).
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
