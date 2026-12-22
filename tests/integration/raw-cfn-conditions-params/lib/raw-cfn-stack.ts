import * as cdk from 'aws-cdk-lib';
import * as cfninc from 'aws-cdk-lib/cloudformation-include';
import type { Construct } from 'constructs';

/** CDKD_TEST_UPDATE also inlines Env, so IsProd ignores parameter defaults on re-import. */
export class RawCfnStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env['CDKD_TEST_UPDATE'] === 'true';

    new cfninc.CfnInclude(this, 'Included', {
      templateFile: 'raw-template.json',
      parameters: update ? { RetentionSeconds: 600, Env: 'dev' } : undefined,
    });
  }
}
