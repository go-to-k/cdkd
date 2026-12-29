import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * One SDK-routed and one Cloud Control-routed resource, each with a declared property to change,
 * a function whose declared reserved concurrency is removed, accepted and set again (#9582), and
 * a function whose plain environment variable sits beside a secret (#9581).
 */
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

    const fn = new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
      reservedConcurrentExecutions: 1,
    });
    (fn.node.defaultChild as lambda.CfnFunction).overrideLogicalId('Fn');

    const secret = new secretsmanager.Secret(this, 'DbSecret', {
      generateSecretString: { excludePunctuation: true, passwordLength: 24 },
    });
    secret.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    (secret.node.defaultChild as secretsmanager.CfnSecret).overrideLogicalId('DbSecret');
    const envFn = new lambda.Function(this, 'EnvFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
      environment: { DB_PASSWORD: secret.secretValue.unsafeUnwrap(), LOG_LEVEL: 'info' },
    });
    (envFn.node.defaultChild as lambda.CfnFunction).overrideLogicalId('EnvFn');
  }
}
