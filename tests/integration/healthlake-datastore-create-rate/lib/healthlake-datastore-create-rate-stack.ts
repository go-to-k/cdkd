import * as cdk from 'aws-cdk-lib';
import * as healthlake from 'aws-cdk-lib/aws-healthlake';
import type { Construct } from 'constructs';

/** Nothing depends on anything, so cdkd would send all three at once. */
export class HealthLakeDatastoreCreateRateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const prefix = process.env['CDKD_TEST_PREFIX'] ?? 'cdkd-integ-hl-rate';
    for (const name of ['First', 'Second', 'Third']) {
      new healthlake.CfnFHIRDatastore(this, name, {
        datastoreTypeVersion: 'R4',
        datastoreName: `${prefix}-${name.toLowerCase()}`,
      });
    }
  }
}
