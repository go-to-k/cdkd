import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * go-to-k/cdkd#7896: a template scalar in the wrong JSON type is sent in its
 * schema's type, as CloudFormation sends it, on both routes, and a value
 * CloudFormation refuses is refused before any AWS call. Each arm writes the
 * mistyped value with `addPropertyOverride`, past the L1's typing, as a
 * `CfnInclude` template or a hand-written one would carry it.
 *
 * `CDKD_TEST_SCALAR_ARMS` (comma list, monotonic across `verify.sh`'s phases):
 * - `sdk`: an `AWS::Events::Rule` (SDK provider, JSON protocol) whose string
 *   `Description` is the NUMBER 7896. Sent as written, EventBridge refuses it
 *   (`SerializationException: NUMBER_VALUE can not be converted to a String`).
 * - `cc`: an `AWS::Logs::MetricFilter` (Cloud Control) whose number
 *   `MetricTransformations[0].DefaultValue` is the STRING "0". Sent as written,
 *   Cloud Control refuses it (`Model validation failed ... expected type:
 *   Number, found: String`).
 * - `refuse`: an `AWS::SQS::Queue` whose integer `DelaySeconds` is "abc",
 *   which CloudFormation refuses: cdkd must refuse the deploy before any AWS
 *   call, naming the member and its expected type.
 */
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
