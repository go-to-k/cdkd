import * as cdk from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** One SDK-routed and one Cloud Control-routed resource, each with a declared property to change. */
export class RefreshObservedDeclaredDriftStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const queue = new sqs.CfnQueue(this, 'Queue', { visibilityTimeout: 45 });
    queue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const logGroup = new logs.CfnLogGroup(this, 'Logs', { retentionInDays: 1 });
    logGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    new logs.CfnMetricFilter(this, 'Filter', {
      logGroupName: logGroup.ref,
      filterPattern: 'ERROR',
      metricTransformations: [
        { metricNamespace: 'CdkdRefreshObservedDeclaredDrift', metricName: 'Errors', metricValue: '1' },
      ],
    });
  }
}
