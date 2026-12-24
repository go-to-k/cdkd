import * as cdk from 'aws-cdk-lib';
import * as glue from 'aws-cdk-lib/aws-glue';
import { Construct } from 'constructs';

/**
 * CDKD_TEST_COMPATIBILITY: the compatibility of both schemas. Glue refuses an update that holds
 * both members of `CheckpointVersion`, and its read model always returns both.
 * covers: AWS::Glue::Registry
 * covers: AWS::Glue::Schema
 */
export class CcExclusiveFilledMemberStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const compatibility = process.env.CDKD_TEST_COMPATIBILITY ?? 'NONE';
    if (!['NONE', 'BACKWARD', 'FULL'].includes(compatibility)) {
      throw new Error(`unknown CDKD_TEST_COMPATIBILITY ${compatibility}`);
    }
    const runId = process.env.CDKD_TEST_RUN_ID ?? 'standalone';

    const registry = new glue.CfnRegistry(this, 'Registry', { name: `cdkd-integ-${runId}` });
    const schema = (name: string, checkpointVersion: glue.CfnSchema.SchemaVersionProperty) =>
      new glue.CfnSchema(this, name, {
        registry: { arn: registry.attrArn },
        name: `${name}-${runId}`,
        dataFormat: 'AVRO',
        compatibility,
        checkpointVersion,
        schemaDefinition: JSON.stringify({
          type: 'record',
          name: 'Event',
          fields: [{ name: 'id', type: 'string' }],
        }),
      });
    schema('ByNumber', { versionNumber: 1 });
    schema('ByLatest', { isLatest: true });
  }
}
