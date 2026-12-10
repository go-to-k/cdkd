import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as healthimaging from 'aws-cdk-lib/aws-healthimaging';

/**
 * One HealthImaging data store, the subject of the stateful guard on a
 * create-only change whose schema lookup fails (issues #2515, #8007).
 *
 *   covers: AWS::HealthImaging::Datastore
 *
 * The type is `ProvisioningType: IMMUTABLE`: Cloud Control has create / read /
 * delete handlers and no update handler, and every writable property —
 * `Tags` included — is create-only in its registry schema. It is in
 * `STATEFUL_TYPES`, has no SDK provider, no `ReplacementRulesRegistry` rule and
 * no schema fixture in tests/fixtures/cfn-schemas/.
 *
 * Phase 2 (CDKD_TEST_UPDATE=true) changes ONE tag value. With
 * `cloudformation:DescribeType` available that is a create-only change and
 * takes the property-driven replacement guard. With the lookup failing, cdkd's
 * bundled create-only snapshot (every registry type since #8007) must classify
 * it the same way, never sending it to Cloud Control as an in-place UPDATE.
 * verify.sh drives both.
 *
 * `DatastoreName` is fixed so verify.sh can find and sweep the data store; a
 * CFn L1 carries no DeletionPolicy, so destroy deletes it.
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
