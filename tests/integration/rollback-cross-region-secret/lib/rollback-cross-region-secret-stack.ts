import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/** The same secret name must hold DIFFERENT values per region, or a wrong-region resolution passes. */

export const PRODUCER_STACK_NAME = 'CdkdRbXregionProducer';
export const CONSUMER_STACK_NAME = 'CdkdRbXregionConsumer';
export const PRODUCER_REGION = 'us-west-2';
export const CONSUMER_REGION = 'us-east-1';
export const PRODUCER_OUTPUT_NAME = 'SharedSecret';

export const SHARED_SECURE_PARAM_NAME = '/cdkd/rollback-xregion/shared-secret';
export const PRODUCER_PROBE_PARAM_NAME = '/cdkd/rollback-xregion/producer-probe';
export const CONSUMER_ECHO_PARAM_NAME = '/cdkd/rollback-xregion/echo';

/**
 * This parameter's value must stay a literal `{{resolve:...}}` in the CONSUMER: scrub classifies
 * only template literals and needs its foreign outputReads.
 */
export const CONSUMER_LOCAL_SECRET_PARAM_NAME = '/cdkd/rollback-xregion/local-secret';
export const LOCAL_LITERAL_VALUE = 'local-literal-no-cross-region-read';
export const SHARED_SECRET_EXPRESSION = `{{resolve:ssm:${SHARED_SECURE_PARAM_NAME}}}`;

export class RbXregionProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-cross-region-secret');

    new ssm.StringParameter(this, 'ProducerProbe', {
      parameterName: PRODUCER_PROBE_PARAM_NAME,
      stringValue: 'producer-probe (rollback cross-region secret fixture)',
      description: 'Created by tests/integration/rollback-cross-region-secret (producer)',
    });

    new cdk.CfnOutput(this, PRODUCER_OUTPUT_NAME, {
      value: SHARED_SECRET_EXPRESSION,
      description:
        'SecureString dynamic reference, resolved in the producer region and consumed cross-region',
    });
  }
}

export class RbXregionConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-cross-region-secret');

    const markerValue = process.env.MARKER_VALUE ?? 'v1';

    // L1 so the logical id is exactly `SecretEcho`.
    const echo = new ssm.CfnParameter(this, 'SecretEcho', {
      type: 'String',
      name: CONSUMER_ECHO_PARAM_NAME,
      value: LOCAL_LITERAL_VALUE,
      description: `cross-region secret echo (${markerValue})`,
    });

    new ssm.CfnParameter(this, 'LocalSecretEcho', {
      type: 'String',
      name: CONSUMER_LOCAL_SECRET_PARAM_NAME,
      value: SHARED_SECRET_EXPRESSION,
      description: 'region-less secret reference resolved by the CONSUMER itself',
    });

    if (process.env.WITH_XREGION === 'true') {
      echo.addPropertyOverride('Value', {
        'Fn::GetStackOutput': {
          StackName: PRODUCER_STACK_NAME,
          OutputName: PRODUCER_OUTPUT_NAME,
          Region: PRODUCER_REGION,
        },
      });
    }

    if (process.env.INJECT_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(echo);
    }
  }
}
