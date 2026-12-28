import * as cdk from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * covers: AWS::SSM::Parameter
 * covers: AWS::Logs::LogGroup
 * covers: AWS::SQS::Queue
 */
export class RollbackReplacementRetainStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const base = '/cdkd-integ/rollback-replacement-retain';
    const retainName = process.env['RETAIN_PARAM_NAME'] ?? `${base}/retain-v1`;
    const controlName = process.env['CONTROL_PARAM_NAME'] ?? `${base}/control-v1`;
    const deletionPolicyName =
      process.env['DELETION_POLICY_PARAM_NAME'] ?? `${base}/deletion-policy-v1`;

    // VALUE is the same in both phases so that create-only `Name` alone drives the replacement.
    const retain = new ssm.CfnParameter(this, 'RetainParam', {
      name: retainName,
      type: 'String',
      value: 'cdkd-rollback-replacement-retain',
      description: 'issue #2598: UpdateReplacePolicy Retain, no DeletionPolicy',
    });
    // Not `applyRemovalPolicy(RETAIN)`: it also sets DeletionPolicy. This arm must have
    // UpdateReplacePolicy only.
    retain.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;

    const control = new ssm.CfnParameter(this, 'ControlParam', {
      name: controlName,
      type: 'String',
      value: 'cdkd-rollback-replacement-retain',
      description: 'issue #2598 control: no DeletionPolicy, no UpdateReplacePolicy',
    });

    const deletionPolicy = new ssm.CfnParameter(this, 'DeletionPolicyParam', {
      name: deletionPolicyName,
      type: 'String',
      value: 'cdkd-rollback-replacement-retain',
      description: 'issue #2598 control: DeletionPolicy Retain, no UpdateReplacePolicy',
    });
    deletionPolicy.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.RETAIN;

    // Must be a name-adopting type (log group): only those are probed before replacement, where
    // the holder hint appears.
    const retainLogGroup = new logs.CfnLogGroup(this, 'RetainLogGroup', {
      logGroupName: process.env['RETAIN_LOG_GROUP_NAME'] ?? `${base}/lg-v1`,
      retentionInDays: 1,
    });
    retainLogGroup.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;

    // #9594: a generated name and both Retain policies, so a destroy lists the copy it keeps.
    // FifoQueue is create-only: `fifo` replaces it.
    const keptQueueMode = process.env['KEPT_QUEUE'];
    const keptQueue =
      keptQueueMode === 'standard' || keptQueueMode === 'fifo'
        ? new sqs.CfnQueue(this, 'KeptQueue', keptQueueMode === 'fifo' ? { fifoQueue: true } : {})
        : undefined;
    keptQueue?.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    if (process.env['ROLLBACK_RETAIN_INTEG_FAIL'] === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailQueue', {
        messageRetentionPeriod: 999999999,
      });
      failing.addDependency(retain);
      failing.addDependency(control);
      failing.addDependency(deletionPolicy);
      failing.addDependency(retainLogGroup);
      if (keptQueue !== undefined) failing.addDependency(keptQueue);
    }
  }
}
