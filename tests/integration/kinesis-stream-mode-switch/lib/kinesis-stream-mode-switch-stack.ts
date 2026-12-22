import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as sqs from 'aws-cdk-lib/aws-sqs';

export class KinesisStreamModeSwitchStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const toOnDemand = process.env.CDKD_TEST_UPDATE === 'true';

    // AWS rate-limits StreamMode switches per stream name, so verify.sh passes a unique name per
    // run.
    const streamName = process.env.CDKD_KINESIS_STREAM_NAME ?? 'cdkd-kinesis-mode-switch-test';

    const stream = new kinesis.Stream(this, 'Stream', {
      streamName,
      streamMode: toOnDemand ? kinesis.StreamMode.ON_DEMAND : kinesis.StreamMode.PROVISIONED,
      ...(toOnDemand ? {} : { shardCount: process.env.CDKD_TEST_SHARDS === '2' ? 2 : 1 }),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const cfnStream = stream.node.defaultChild as kinesis.CfnStream;
    // The L2 always declares ShardCount for PROVISIONED, so removing it needs a deletion override.
    if (!toOnDemand && process.env.CDKD_TEST_SHARDCOUNT_REMOVAL === 'true') {
      cfnStream.addPropertyDeletionOverride('ShardCount');
    }
    const metricsRollback = process.env.CDKD_TEST_METRICS_ROLLBACK === 'true';
    if (metricsRollback) {
      cfnStream.desiredShardLevelMetrics = ['IncomingBytes'];
    } else if (process.env.CDKD_TEST_REMOVAL !== 'true') {
      cfnStream.desiredShardLevelMetrics = toOnDemand
        ? ['ALL']
        : ['IncomingBytes', 'OutgoingBytes'];
    }
    if (process.env.CDKD_TEST_REMOVAL !== 'true') {
      cfnStream.maxRecordSizeInKiB = toOnDemand ? 4096 : 2048;
    }
    // The L2 always declares RetentionPeriodHours (24 if unset), so removal needs a deletion
    // override.
    const redeclare = process.env.CDKD_TEST_REDECLARE;
    if (redeclare === 'empty') cfnStream.desiredShardLevelMetrics = [];
    if (redeclare === 'outgoing') cfnStream.desiredShardLevelMetrics = ['OutgoingBytes'];
    if (metricsRollback) {
      cfnStream.retentionPeriodHours = 72;
    } else if (redeclare === 'empty') {
      cfnStream.retentionPeriodHours = 24;
    } else if (process.env.CDKD_TEST_REMOVAL === 'true') {
      cfnStream.addPropertyDeletionOverride('RetentionPeriodHours');
    } else if (toOnDemand) {
      cfnStream.retentionPeriodHours = 48;
    }
    if (toOnDemand) cfnStream.recordDistributionStrategy = 'AUTO';

    const strategyStream = new kinesis.Stream(this, 'StrategyStream', {
      streamName: `${streamName}-rds`,
      streamMode: kinesis.StreamMode.ON_DEMAND,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    if (process.env.CDKD_TEST_REMOVAL !== 'true') {
      (strategyStream.node.defaultChild as kinesis.CfnStream).recordDistributionStrategy = 'AUTO';
    }
    const strategyMode = process.env.CDKD_TEST_RDS_MODE;
    const strategyCfn = strategyStream.node.defaultChild as kinesis.CfnStream;
    if (strategyMode === 'provisioned') {
      strategyCfn.addPropertyOverride('StreamModeDetails.StreamMode', 'PROVISIONED');
    } else if (strategyMode === 'removed') {
      strategyCfn.addPropertyDeletionOverride('StreamModeDetails');
    }
    if (metricsRollback) {
      // Retention 10 is deliberately invalid (SQS minimum 60 s) to force a rollback after the
      // stream update.
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
      doomed.addDependency(cfnStream);
    }
    if (process.env.CDKD_TEST_RETENTION === '48') {
      (strategyStream.node.defaultChild as kinesis.CfnStream).retentionPeriodHours = 48;
    } else if (process.env.CDKD_TEST_REMOVAL === 'true') {
      (strategyStream.node.defaultChild as kinesis.CfnStream).addPropertyDeletionOverride(
        'RetentionPeriodHours'
      );
    }
  }
}
