import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/** `addPropertyOverride` writes the mistyped values past the L1 typing on purpose. */
export class SchemaScalarCoerceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const arms = new Set((process.env['CDKD_TEST_SCALAR_ARMS'] ?? '').split(',').filter(Boolean));

    if (arms.has('sdk')) {
      const rule = new events.CfnRule(this, 'MistypedRule', {
        name: `${id}-rule`,
        scheduleExpression: 'rate(1 day)',
        state: 'DISABLED',
      });
      rule.addPropertyOverride('Description', 7896);
    }

    if (arms.has('cc')) {
      const group = new logs.LogGroup(this, 'FilteredGroup', {
        logGroupName: `/cdkd-integ/${id}`,
        retention: logs.RetentionDays.ONE_DAY,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      const filter = new logs.CfnMetricFilter(this, 'MistypedFilter', {
        logGroupName: group.logGroupName,
        filterName: `${id}-filter`,
        filterPattern: 'ERROR',
        metricTransformations: [
          { metricName: 'Errors', metricNamespace: 'CdkdScalarCoerce7896', metricValue: '1' },
        ],
      });
      filter.addPropertyOverride('MetricTransformations.0.DefaultValue', '0');
    }

    if (arms.has('refuse')) {
      const queue = new sqs.CfnQueue(this, 'RefusedQueue', { queueName: `${id}-refused` });
      queue.addPropertyOverride('DelaySeconds', 'abc');
      queue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }
  }
}
