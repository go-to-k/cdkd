import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/** CDKD_V13_EDIT exists because an unchanged template saves no state record. */
export class SchemaV12ToV13MigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const prefix = process.env.CDKD_V13_PREFIX ?? '/cdkd-integ/schema-v12-to-v13/unset';
    const edit = process.env.CDKD_V13_EDIT ?? 'initial';

    const param = new ssm.CfnParameter(this, 'Param', {
      name: `${prefix}/param`,
      type: 'String',
      value: `schema-v13-param-${edit}`,
    });
    param.overrideLogicalId('Param');

    const plain = new ssm.CfnParameter(this, 'Plain', {
      name: `${prefix}/plain`,
      type: 'String',
      value: 'schema-v13-plain-control',
    });
    plain.overrideLogicalId('Plain');
  }
}
