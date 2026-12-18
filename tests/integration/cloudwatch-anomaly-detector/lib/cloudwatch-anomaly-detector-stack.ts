import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';

/**
 * Fixture for issue #1304: the AWS::CloudWatch::AnomalyDetector SDK provider.
 *
 * CREATE: an anomaly detection model on the queue's NumberOfMessagesSent
 * metric (the L1 top-level single-metric tuple — what CfnAnomalyDetector
 * emits for the plain usage).
 *
 * UPDATE (CDKD_TEST_UPDATE=true): adds a Configuration (MetricTimeZone) —
 * the only in-place-mutable property per the registry schema (everything
 * else is createOnly and would classify as replacement).
 */
export class CloudWatchAnomalyDetectorStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const queue = new sqs.Queue(this, 'MetricQueue', {
      queueName: 'cdkd-anomaly-detector-queue',
    });

    const detector = new cloudwatch.CfnAnomalyDetector(this, 'Detector', {
      namespace: 'AWS/SQS',
      metricName: 'NumberOfMessagesSent',
      stat: 'Sum',
      dimensions: [{ name: 'QueueName', value: queue.queueName }],
      ...(isUpdate
        ? {
            configuration: {
              // NOTE: the CFn property is MetricTimeZone (capital Z) while
              // the SDK field is MetricTimezone (lowercase z) — the provider
              // re-keys it; verify.sh asserts the value reads back.
              metricTimeZone: 'UTC',
              excludedTimeRanges: [
                // go-to-k/cdkd#5311: CFn's documented format has NO offset and
                // CFn reads it as UTC. verify.sh deploys this phase under
                // TZ=Asia/Tokyo and asserts the exact instants read back.
                {
                  startTime: '2026-01-01T00:00:00',
                  endTime: '2026-01-02T00:00:00',
                },
                // An explicit offset keeps meaning what it says.
                {
                  startTime: '2026-03-01T09:00:00+09:00',
                  endTime: '2026-03-02T00:00:00Z',
                },
              ],
            },
          }
        : {}),
    });

    // go-to-k/cdkd#8592: an alarm on the detector's band, a static alarm and a
    // composite alarm over both. Each writes only itself, so verify.sh's Phase
    // 2c changes the band alarm and the composite out of band and expects
    // `drift --revert` to put both back, not refuse them as sibling writes.
    const metric = {
      namespace: 'AWS/SQS',
      metricName: 'NumberOfMessagesSent',
      dimensions: [{ name: 'QueueName', value: queue.queueName }],
    };
    const bandAlarm = new cloudwatch.CfnAlarm(this, 'BandAlarm', {
      alarmName: 'cdkd-anomaly-detector-band',
      comparisonOperator: 'GreaterThanUpperThreshold',
      evaluationPeriods: 2,
      thresholdMetricId: 'ad1',
      metrics: [
        { id: 'm1', metricStat: { metric, period: 300, stat: 'Sum' }, returnData: true },
        { id: 'ad1', expression: 'ANOMALY_DETECTION_BAND(m1, 2)', returnData: true },
      ],
    });
    const staticAlarm = new cloudwatch.CfnAlarm(this, 'StaticAlarm', {
      alarmName: 'cdkd-anomaly-detector-static',
      comparisonOperator: 'GreaterThanThreshold',
      evaluationPeriods: 1,
      threshold: 100,
      period: 300,
      statistic: 'Sum',
      ...metric,
    });
    new cloudwatch.CfnCompositeAlarm(this, 'Composite', {
      alarmName: 'cdkd-anomaly-detector-composite',
      alarmRule: `ALARM("${bandAlarm.ref}") OR ALARM("${staticAlarm.ref}")`,
    });

    // Exercises the provider's read-only `Id` attribute (Fn::GetAtt) —
    // resolved from the cached attributes written at create/update time.
    new cdk.CfnOutput(this, 'DetectorId', {
      value: detector.getAtt('Id').toString(),
    });
    // The current registry schema's name for the same attribute (#4668).
    new cdk.CfnOutput(this, 'AnomalyDetectorId', {
      value: detector.getAtt('AnomalyDetectorId').toString(),
    });
    // go-to-k/cdkd#8604: Ref is the AWS id too, as CloudFormation returns.
    new cdk.CfnOutput(this, 'DetectorRef', { value: detector.ref });
  }
}
