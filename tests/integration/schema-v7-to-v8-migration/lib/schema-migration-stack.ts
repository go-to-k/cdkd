import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

const PRODUCER_STACK_NAME = 'CdkdSchemaV7ToV8MigrationProducer';
const PRODUCER_PARAM_NAME = '/cdkd/schema-v7-to-v8-migration/producer';
const CONSUMER_PARAM_NAME = '/cdkd/schema-v7-to-v8-migration/consumer';

export class SchemaMigrationProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env['CDKD_TEST_SCHEMA_PHASE'] ?? 'v7';

    const producer = new ssm.StringParameter(this, 'ProducerProbe', {
      parameterName: PRODUCER_PARAM_NAME,
      stringValue: `producer-value-v8-fixture (phase=${phase})`,
      description: 'Created by tests/integration/schema-v7-to-v8-migration (producer)',
    });

    new cdk.CfnOutput(this, 'ProducerArn', {
      value: producer.parameterArn,
      description: 'ARN of the producer SSM parameter — consumed via Fn::GetStackOutput',
    });
  }
}

export class SchemaMigrationConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // The phase changes the description; with no change cdkd skips the state write and the version
    // stays 7.
    const phase = process.env['CDKD_TEST_SCHEMA_PHASE'] ?? 'v7';

    const consumer = new ssm.CfnParameter(this, 'ConsumerProbe', {
      type: 'String',
      name: CONSUMER_PARAM_NAME,
      value: 'placeholder-replaced-at-deploy-time',
      description: `Consumer probe — reads producer's ARN via Fn::GetStackOutput (phase=${phase})`,
    });
    consumer.addPropertyOverride('Value', {
      'Fn::GetStackOutput': {
        StackName: PRODUCER_STACK_NAME,
        OutputName: 'ProducerArn',
      },
    });
  }
}
