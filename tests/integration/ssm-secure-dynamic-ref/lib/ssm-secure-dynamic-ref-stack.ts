import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/** covers: AWS::Lambda::Function */
export class SsmSecureDynamicRefStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Must match the names verify.sh derives and seeds.
    const paramName = `cdkd-test-ssm-secure-${this.account}`;
    const versionedParamName = `cdkd-test-ssm-secure-versioned-${this.account}`;
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const fn = new lambda.Function(this, 'ConsumerFn', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({ statusCode: 200 });'),
      timeout: cdk.Duration.seconds(10),
      environment: {
        SSM_SECURE_WHOLE: `{{resolve:ssm-secure:${paramName}}}`,
        SSM_SECURE_EMBEDDED: `postgres://app-svc:{{resolve:ssm-secure:${paramName}}}@db.internal:5432/app`,
        SSM_SECURE_VERSIONED: `{{resolve:ssm-secure:${versionedParamName}:1}}`,
        // Must be the same parameter as the whole and embedded forms, but version-pinned: that is
        // the collision shape under test.
        SSM_SECURE_VERSIONED_SAME: `{{resolve:ssm-secure:${paramName}:1}}`,
        // Public control: keeps a no-plaintext state scan from passing on an empty env block.
        PUBLIC_CONTROL: 'cdkd-2482-public-control',
      },
    });

    if (isUpdate) {
      cdk.Tags.of(fn).add('cdkd-update-probe', 'true');
    }

    if (process.env.CDKD_TEST_SCRUB_TWIN === 'true') {
      const suffix = process.env.CDKD_TEST_SCRUB_TWIN_SUFFIX ?? 'local';
      const queueName = `cdkd-scrub-twin-${suffix}`;
      const queue = new sqs.Queue(this, 'ScrubTwinQueue', { queueName });
      const queueArn = `arn:aws:sqs:${this.region}:${this.account}:${queueName}`;
      const rule = new events.CfnRule(this, 'ScrubTwinRule', {
        name: `cdkd-scrub-twin-${suffix}`,
        state: 'DISABLED',
        scheduleExpression: 'rate(1 day)',
        targets: [
          { id: 't0', arn: queueArn, input: `{"pw":"{{resolve:ssm-secure:${paramName}}}"}` },
          { id: 't1', arn: queueArn, input: `{"pw":"{{resolve:ssm-secure:${paramName}:1}}"}` },
        ],
      });
      rule.node.addDependency(queue);
      new events.CfnRule(this, 'ScrubTwinGetAttRule', {
        name: `cdkd-scrub-twin-${suffix}-getatt`,
        state: 'DISABLED',
        scheduleExpression: 'rate(1 day)',
        targets: [
          { id: 't0', arn: queue.queueArn, input: `{"pw":"{{resolve:ssm-secure:${paramName}}}"}` },
          { id: 't1', arn: queue.queueArn, input: `{"pw":"{{resolve:ssm-secure:${paramName}:1}}"}` },
        ],
      });
    }

    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
  }
}
