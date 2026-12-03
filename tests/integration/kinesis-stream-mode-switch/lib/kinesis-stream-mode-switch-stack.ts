import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as sqs from 'aws-cdk-lib/aws-sqs';

// cdkd Kinesis StreamMode-switch integ probe.
//
// Phase 1 (base): PROVISIONED, 1 shard, two explicit shard-level metrics,
//                 MaxRecordSizeInKiB 2048.
// Phase 2 (CDKD_TEST_UPDATE=true): ON_DEMAND, metrics switched to the `ALL`
//                 shorthand, MaxRecordSizeInKiB 4096, RecordDistributionStrategy
//                 AUTO.
// Phase 2c (+ CDKD_TEST_REMOVAL=true): the second, always-ON_DEMAND stream
//                 drops its RecordDistributionStrategy (created as AUTO), and
//                 the first stream drops its MaxRecordSizeInKiB (4096), its
//                 DesiredShardLevelMetrics (ALL), which CloudFormation keeps
//                 enabled (go-to-k/cdkd#7506), and its RetentionPeriodHours
//                 (48), which CloudFormation keeps too (go-to-k/cdkd#7538).
// Phase 2c2 (+ CDKD_TEST_RDS_MODE=provisioned|removed): the second stream
//                 switches to PROVISIONED without ShardCount, which cdkd
//                 refuses as CloudFormation fails it (go-to-k/cdkd#7619).
// Phase 2r (+ CDKD_TEST_METRICS_ROLLBACK=true): the first stream declares
//                 [IncomingBytes] and a 72h retention beside a queue SQS
//                 refuses (created after the stream), so the deploy rolls the
//                 stream back to a record that declares neither
//                 (go-to-k/cdkd#7506, go-to-k/cdkd#7538).
//
// The Phase 2 property changes are the issue #609 backfill of
// `DesiredShardLevelMetrics` + `MaxRecordSizeInKiB`. Both are asserted against
// AWS (not just cdkd state) in verify.sh, per this repo's rule that a backfill
// integ must prove the property reached AWS. `ALL` is the interesting case: AWS
// EXPANDS it into seven metric names and never stores the literal, so cdkd
// expands it on the wire, records the expanded list via `effectiveProperties`,
// and narrows both diff sides through `canonicalizeDesiredProperties` — the
// fixture asserts the resulting `cdkd diff` is clean, which is what proves the
// two halves agree.
//
// CFn applies a StreamModeDetails change in place via UpdateStreamMode. cdkd's
// kinesis-provider.update() previously had no UpdateStreamMode call, so the
// switch was silently dropped: the deploy reported success while AWS kept the
// old mode (and the next diff saw no change, so it could never self-heal). The
// fix wires UpdateStreamMode into update(); this fixture proves the switch
// actually reaches AWS.
export class KinesisStreamModeSwitchStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const toOnDemand = process.env.CDKD_TEST_UPDATE === 'true';

    // AWS rate-limits StreamMode switches per stream NAME (a few per rolling
    // 24h window), so verify.sh hands each run a unique name to keep the test
    // repeatable; fall back to a fixed name for a one-off manual deploy.
    const streamName = process.env.CDKD_KINESIS_STREAM_NAME ?? 'cdkd-kinesis-mode-switch-test';

    const stream = new kinesis.Stream(this, 'Stream', {
      streamName,
      streamMode: toOnDemand ? kinesis.StreamMode.ON_DEMAND : kinesis.StreamMode.PROVISIONED,
      // go-to-k/cdkd#7538: CDKD_TEST_SHARDS=2 (verify.sh Phase 1c) reshards the
      // PROVISIONED stream to 2 so the ShardCount removal below has a count a
      // pre-fix `?? 1` would visibly lower.
      ...(toOnDemand ? {} : { shardCount: process.env.CDKD_TEST_SHARDS === '2' ? 2 : 1 }),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Issue #609 backfill coverage. Neither property is exposed on the L2, so
    // they are set on the L1 child. These are VALID values (unlike the
    // malformed-shape probes elsewhere in the tree), so the L1 accepts them
    // directly and no `addPropertyOverride` escape is needed.
    const cfnStream = stream.node.defaultChild as kinesis.CfnStream;
    // go-to-k/cdkd#7538: CloudFormation FAILS a template removing ShardCount
    // from a PROVISIONED stream ("ShardCount is expected when
    // StreamMode=PROVISIONED"), so cdkd refuses it before any call. The L2
    // always declares ShardCount there, so the removal is a deletion override.
    if (!toOnDemand && process.env.CDKD_TEST_SHARDCOUNT_REMOVAL === 'true') {
      cfnStream.addPropertyDeletionOverride('ShardCount');
    }
    // Phase 1 lists two metrics explicitly; Phase 2 switches to the `ALL`
    // shorthand, which AWS expands to seven names server-side.
    // go-to-k/cdkd#7506: CDKD_TEST_REMOVAL drops the property, and
    // CloudFormation keeps the live metrics enabled (CFn A/B), so cdkd must
    // send nothing.
    const metricsRollback = process.env.CDKD_TEST_METRICS_ROLLBACK === 'true';
    if (metricsRollback) {
      cfnStream.desiredShardLevelMetrics = ['IncomingBytes'];
    } else if (process.env.CDKD_TEST_REMOVAL !== 'true') {
      cfnStream.desiredShardLevelMetrics = toOnDemand
        ? ['ALL']
        : ['IncomingBytes', 'OutgoingBytes'];
    }
    // go-to-k/cdkd#1160 REMOVAL path: CDKD_TEST_REMOVAL drops the Phase 2 size,
    // and CloudFormation resets a removed MaxRecordSizeInKiB to 1024 (CFn A/B),
    // so cdkd must send that reset.
    if (process.env.CDKD_TEST_REMOVAL !== 'true') {
      cfnStream.maxRecordSizeInKiB = toOnDemand ? 4096 : 2048;
    }
    // go-to-k/cdkd#7538: Phase 2 raises the retention to 48h and
    // CDKD_TEST_REMOVAL drops it; CloudFormation keeps the live 48h (CFn A/B),
    // so cdkd must send nothing. Phase 2r raises it to 72h in the deploy that
    // rolls back, which must converge to the observed 48h, not AWS's 24h.
    // The L2 always declares RetentionPeriodHours (24 when unset), so the
    // removal is a deletion override: without it the template declares 24.
    // go-to-k/cdkd#7563: CDKD_TEST_REDECLARE=empty declares AWS's default 24h
    // retention again over the record the kept removal left without it (live
    // 48h), which must lower the stream to 24h, and declares
    // `DesiredShardLevelMetrics: []`, a no-op there on CloudFormation (A/B).
    // CDKD_TEST_REDECLARE=outgoing declares [OutgoingBytes]: over that
    // recorded [] a plain diff (the kept seven stay), and over a record
    // without the list an exact sync, as CloudFormation does (A/Bs). Both
    // run under CDKD_TEST_REMOVAL's other removals.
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
    // go-to-k/cdkd#2762 UPDATE path: `RecordDistributionStrategy` is ON_DEMAND
    // only, so it arrives with the Phase 2 mode switch and must be sent AFTER
    // UpdateStreamMode. Kept under CDKD_TEST_REMOVAL: it is the retained
    // sibling of the removal below.
    if (toOnDemand) cfnStream.recordDistributionStrategy = 'AUTO';

    // go-to-k/cdkd#2762 CREATE + REMOVAL path: an ON_DEMAND stream created with
    // `AUTO` (on `CreateStream` itself). CDKD_TEST_REMOVAL drops the property,
    // and CloudFormation resets a removed strategy to `USER_PARTITION_KEY`
    // (CFn A/B), so cdkd must too.
    const strategyStream = new kinesis.Stream(this, 'StrategyStream', {
      streamName: `${streamName}-rds`,
      streamMode: kinesis.StreamMode.ON_DEMAND,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    if (process.env.CDKD_TEST_REMOVAL !== 'true') {
      (strategyStream.node.defaultChild as kinesis.CfnStream).recordDistributionStrategy = 'AUTO';
    }
    // go-to-k/cdkd#7619: CloudFormation FAILS a switch from ON_DEMAND to
    // PROVISIONED without ShardCount ("ShardCount is expected when
    // StreamMode=PROVISIONED"), declared or by removing StreamModeDetails, so
    // cdkd refuses it before any call. CDKD_TEST_RDS_MODE (verify.sh Phase
    // 2c2, after Phase 2c reset the strategy off AUTO, which AWS would refuse
    // a switch on for its own reason) does each through an override: the L2
    // declares no ShardCount for an ON_DEMAND stream.
    const strategyMode = process.env.CDKD_TEST_RDS_MODE;
    const strategyCfn = strategyStream.node.defaultChild as kinesis.CfnStream;
    if (strategyMode === 'provisioned') {
      strategyCfn.addPropertyOverride('StreamModeDetails.StreamMode', 'PROVISIONED');
    } else if (strategyMode === 'removed') {
      strategyCfn.addPropertyDeletionOverride('StreamModeDetails');
    }
    if (metricsRollback) {
      // Created after the stream's update and refused by SQS (the minimum
      // retention is 60 s), so the deploy rolls the stream back (#7506).
      const doomed = new sqs.CfnQueue(this, 'DoomedQueue', { messageRetentionPeriod: 10 });
      doomed.addDependency(cfnStream);
    }
    // go-to-k/cdkd#5487: CDKD_TEST_RETENTION=48 raises the retention period,
    // which verify.sh's Phase 2d cuts short with a per-type deadline.
    if (process.env.CDKD_TEST_RETENTION === '48') {
      (strategyStream.node.defaultChild as kinesis.CfnStream).retentionPeriodHours = 48;
    } else if (process.env.CDKD_TEST_REMOVAL === 'true') {
      // go-to-k/cdkd#7538: from Phase 2c on the template declares no
      // retention (the L2 would declare 24), so Phase 2d's redeploy converges
      // the unsettled 48h through the record's observed snapshot (24h) and
      // Phase 2e's rollback through the restored record's.
      (strategyStream.node.defaultChild as kinesis.CfnStream).addPropertyDeletionOverride(
        'RetentionPeriodHours'
      );
    }
  }
}
