import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export class SchemaMigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // The phase env var must change the value: a no-change deploy writes no state, so the version
    // would never upgrade.
    const phase = process.env['CDKD_TEST_SCHEMA_PHASE'] ?? 'v6';

    new ssm.StringParameter(this, 'MigrationProbe', {
      parameterName: '/cdkd/schema-v6-to-v7-migration/probe',
      stringValue: `cdkd schema v6 -> v7 migration probe (phase=${phase})`,
      description: 'Created by tests/integration/schema-v6-to-v7-migration',
    });
  }
}
