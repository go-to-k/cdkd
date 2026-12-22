import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export const SHARED_NAME = 'CdkdSchemaV8ToV9SharedName';
export const PRODUCER_PARAM_NAME = '/cdkd/schema-v8-to-v9-migration/producer';
export const DECOY_PARAM_NAME = '/cdkd/schema-v8-to-v9-migration/decoy';
export const CONSUMER_PARAM_NAME = '/cdkd/schema-v8-to-v9-migration/consumer';

function phase(): string {
  return process.env['CDKD_TEST_SCHEMA_PHASE'] ?? 'v8';
}

export class SchemaMigrationProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const producer = new ssm.StringParameter(this, 'ProducerProbe', {
      parameterName: PRODUCER_PARAM_NAME,
      stringValue: `producer-value (phase=${phase()})`,
      description: `Created by tests/integration/schema-v8-to-v9-migration (producer, phase=${phase()})`,
    });

    // The output name deliberately differs from SHARED_NAME, to tell an export alias from a plain
    // output name.
    new cdk.CfnOutput(this, 'ProducerArn', {
      value: producer.parameterArn,
      exportName: SHARED_NAME,
      description: 'ARN of the producer SSM parameter — exported under SHARED_NAME',
    });
  }
}

export class SchemaMigrationDecoyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const decoy = new ssm.StringParameter(this, 'DecoyProbe', {
      parameterName: DECOY_PARAM_NAME,
      stringValue: `decoy-value (phase=${phase()})`,
      description: `Created by tests/integration/schema-v8-to-v9-migration (decoy, phase=${phase()})`,
    });

    // Deliberately no exportName: a plain output named like the producer's export.
    new cdk.CfnOutput(this, SHARED_NAME, {
      value: decoy.parameterArn,
      description: 'ARN of the decoy SSM parameter — a plain output, NOT an export',
    });
  }
}

export class SchemaMigrationConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new ssm.CfnParameter(this, 'ConsumerProbe', {
      type: 'String',
      name: CONSUMER_PARAM_NAME,
      value: cdk.Fn.importValue(SHARED_NAME),
      description: `Consumer probe — reads SHARED_NAME via Fn::ImportValue (phase=${phase()})`,
    });
  }
}
