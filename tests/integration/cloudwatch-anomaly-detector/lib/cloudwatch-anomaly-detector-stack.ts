import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';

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
              // CFn spells it MetricTimeZone; the SDK field is MetricTimezone.
              metricTimeZone: 'UTC',
              excludedTimeRanges: [
                // Offset-less on purpose: CloudFormation reads these as UTC.
                {
                  startTime: '2026-01-01T00:00:00',
                  endTime: '2026-01-02T00:00:00',
                },
                {
                  startTime: '2026-03-01T09:00:00+09:00',
                  endTime: '2026-03-02T00:00:00Z',
                },
              ],
            },
          }
        : {}),
    });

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

    new cdk.CfnOutput(this, 'DetectorId', {
      value: detector.getAtt('Id').toString(),
    });
    new cdk.CfnOutput(this, 'AnomalyDetectorId', {
      value: detector.getAtt('AnomalyDetectorId').toString(),
    });
    new cdk.CfnOutput(this, 'DetectorRef', { value: detector.ref });
  }
}
