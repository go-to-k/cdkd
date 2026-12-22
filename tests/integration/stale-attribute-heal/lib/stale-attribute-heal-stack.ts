import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

export class StaleAttributeHealStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const param = new ssm.CfnParameter(this, 'Param', {
      // Literal name: verify.sh reads the live parameter by it.
      name: '/cdkd-test/stale-attribute-heal/param',
      type: 'String',
      value: 'stale-attribute-heal',
    });

    if (process.env.CDKD_TEST_UPDATE === 'true') {
      new cdk.CfnOutput(this, 'ParamArn', { value: param.attrArn });
    }
  }
}
