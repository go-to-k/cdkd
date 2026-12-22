import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export const PRODUCER_STACK_NAME = 'CdkdRbNestedXregionProducer';
export const CONSUMER_STACK_NAME = 'CdkdRbNestedXregionConsumer';
export const PRODUCER_REGION = 'us-west-2';
export const CONSUMER_REGION = 'us-east-1';
export const PRODUCER_OUTPUT_NAME = 'SharedSecret';

/** verify.sh seeds this in BOTH regions with DIFFERENT values. */
export const SHARED_SECURE_PARAM_NAME = '/cdkd/rollback-nested-xregion/shared-secret';
export const PRODUCER_PROBE_PARAM_NAME = '/cdkd/rollback-nested-xregion/producer-probe';
export const CHILD_ECHO_PARAM_NAME = '/cdkd/rollback-nested-xregion/echo';
export const LOCAL_LITERAL_VALUE = 'local-literal-no-cross-region-read';
export const CHILD_FAILING_QUEUE_PREFIX = 'CdkdRbNestedXregionChildFailing';
/** Must stay region-less: that is what this fixture tests. */
export const SHARED_SECRET_EXPRESSION = `{{resolve:ssm:${SHARED_SECURE_PARAM_NAME}}}`;

// covers: AWS::CloudFormation::Stack
export class RbNestedXregionProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-nested-cross-region-secret');

    new ssm.StringParameter(this, 'ProducerProbe', {
      parameterName: PRODUCER_PROBE_PARAM_NAME,
      stringValue: 'producer-probe (rollback nested cross-region secret fixture)',
      description: 'Created by tests/integration/rollback-nested-cross-region-secret (producer)',
    });

    new cdk.CfnOutput(this, PRODUCER_OUTPUT_NAME, {
      value: SHARED_SECRET_EXPRESSION,
      description:
        'SecureString dynamic reference, resolved in the producer region and consumed cross-region',
    });
  }
}

class ChildNestedStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps) {
    super(scope, id, props);
    // Pins the row's logical id so the child state key is `<Parent>~Child`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    const shared = new cdk.CfnParameter(this, 'SharedValue', { type: 'String' });
    const markerValue = process.env.MARKER_VALUE ?? 'v1';

    // L1 so the logical id is exactly `SecretEcho`.
    const echo = new ssm.CfnParameter(this, 'SecretEcho', {
      type: 'String',
      name: CHILD_ECHO_PARAM_NAME,
      value: shared.valueAsString,
      description: `nested cross-region secret echo (${markerValue})`,
    });

    if (process.env.INJECT_CHILD_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'ChildFailingQueue', {
        queueName: `${CHILD_FAILING_QUEUE_PREFIX}-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(echo);
    }
  }
}

export class RbNestedXregionConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const child = new ChildNestedStack(this, 'Child', {
      parameters: { SharedValue: LOCAL_LITERAL_VALUE },
    });

    if (process.env.WITH_XREGION === 'true') {
      (child.nestedStackResource as cdk.CfnResource).addPropertyOverride(
        'Parameters.SharedValue',
        {
          'Fn::GetStackOutput': {
            StackName: PRODUCER_STACK_NAME,
            OutputName: PRODUCER_OUTPUT_NAME,
            Region: PRODUCER_REGION,
          },
        }
      );
    }

    if (process.env.INJECT_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(child.nestedStackResource!);
    }
  }
}
