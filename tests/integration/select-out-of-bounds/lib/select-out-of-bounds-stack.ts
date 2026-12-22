import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * The stack name must hold no `-` (index 1 is out of bounds), and `Good` must not depend on `Bad`,
 * so rollback has to remove it.
 */
export class SelectOutOfBoundsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new ssm.StringParameter(this, 'Good', {
      parameterName: '/cdkd-select-oob/good',
      stringValue: 'ok',
    });
    new ssm.StringParameter(this, 'Bad', {
      parameterName: '/cdkd-select-oob/bad',
      stringValue: cdk.Fn.select(1, cdk.Fn.split('-', cdk.Aws.STACK_NAME)),
    });
  }
}
