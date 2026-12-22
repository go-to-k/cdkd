import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatch_actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';

export class CloudWatchStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const alarmTopic = new sns.Topic(this, 'AlarmTopic', {
      displayName: 'CloudWatch Alarm Notifications',
    });

    const logGroup = new logs.LogGroup(this, 'AppLogGroup', {
      logGroupName: `/cdkd/cloudwatch-example/${this.stackName}`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const metricFilter = new logs.MetricFilter(this, 'ErrorMetricFilter', {
      logGroup,
      filterPattern: logs.FilterPattern.literal('ERROR'),
      metricNamespace: 'CdkdCloudWatchExample',
      metricName: 'ErrorCount',
      metricValue: '1',
      defaultValue: 0,
    });

    const alarm = new cloudwatch.Alarm(this, 'ErrorAlarm', {
      alarmDescription: 'Alarm when error count exceeds threshold',
      metric: metricFilter.metric({
        statistic: 'p99',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      evaluateLowSampleCountPercentile: 'ignore',
    });

    cdk.Tags.of(alarm).add('Team', 'Platform');

    // addPropertyOverride because the pinned aws-cdk-lib L1 lacks ActionConfiguration.
    const updatePhase = process.env['CDKD_TEST_UPDATE'] === 'true';
    const cfnAlarm = alarm.node.defaultChild as cloudwatch.CfnAlarm;
    cfnAlarm.addPropertyOverride('WarmUpConfiguration', {
      WarmUpPeriodDurationInMinutes: updatePhase ? 30 : 15,
      OnlyStartEvaluatingAfterWarmUpPeriodEnds: !updatePhase,
    });
    if (!updatePhase) {
      cfnAlarm.addPropertyOverride('ActionConfiguration', {
        AlarmTagsPropagation: { Enabled: true, IncludedTagKeys: ['Team'] },
      });
      cfnAlarm.addPropertyOverride('EvaluationWindow', { WallClockWindow: { Timezone: 'UTC' } });
    }

    // Raw CfnResource: a PromQL alarm must have no metric members, which L1 required props could
    // add.
    if (process.env['CDKD_TEST_PROMQL'] === 'true') {
      new cdk.CfnResource(this, 'PromQLAlarm', {
        type: 'AWS::CloudWatch::Alarm',
        properties: {
          AlarmName: `${this.stackName}-promql`,
          AlarmDescription: 'cdkd integ: PromQL alarm (go-to-k/cdkd#5524)',
          EvaluationCriteria: {
            PromQLCriteria: { Query: 'avg(rate(http_requests_total[5m])) > 100' },
          },
          EvaluationInterval: Number(process.env['CDKD_TEST_PROMQL_INTERVAL'] ?? '60'),
        },
      });
    }

    alarm.addAlarmAction(new cloudwatch_actions.SnsAction(alarmTopic));

    new logs.CfnLogStream(this, 'TestLogStream', {
      logGroupName: logGroup.logGroupName,
      logStreamName: `${this.stackName}-test-stream`,
    });

    new cdk.CfnOutput(this, 'LogGroupName', {
      value: logGroup.logGroupName,
      description: 'CloudWatch Log Group name',
    });

    new cdk.CfnOutput(this, 'AlarmArn', {
      value: alarm.alarmArn,
      description: 'CloudWatch Alarm ARN',
    });

    new cdk.CfnOutput(this, 'TopicArn', {
      value: alarmTopic.topicArn,
      description: 'SNS Topic ARN',
    });
  }
}
