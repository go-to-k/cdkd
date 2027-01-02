import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const PARAMETERS = 130;

export class ImportMigrateOver100ResourcesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    cdk.Tags.of(this).add('cdkd-integ', 'import-migrate-over-100');
    const parameters: ssm.CfnParameter[] = [];
    for (let i = 0; i < PARAMETERS; i++) {
      // Each of the second half refers to one of the first, so some references cross row 100.
      const referred = parameters[i - PARAMETERS / 2];
      parameters.push(
        new ssm.CfnParameter(this, `Parameter${i}`, {
          type: 'String',
          value: referred === undefined ? `value-${i}` : referred.ref,
        })
      );
    }
  }
}
