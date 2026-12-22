import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** covers: AWS::SSM::Parameter */
export class TerminationProtectionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, {
      ...props,
      terminationProtection: process.env.CDKD_TEST_UPDATE === 'true' ? false : true,
    });

    new ssm.StringParameter(this, 'Param', {
      stringValue: 'protected',
    });
  }
}
