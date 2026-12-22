import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as healthimaging from 'aws-cdk-lib/aws-healthimaging';

/**
 * verify.sh finds and sweeps the data store by its fixed `DatastoreName`; keep the two in sync.
 *   covers: AWS::HealthImaging::Datastore
 */
export class HealthImagingStatefulUpdateFallbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_UPDATE === 'true' ? 'updated' : 'baseline';
    new healthimaging.CfnDatastore(this, 'Datastore', {
      datastoreName: 'cdkd-integ-healthimaging-stateful-fallback',
      tags: { phase },
    });
  }
}
