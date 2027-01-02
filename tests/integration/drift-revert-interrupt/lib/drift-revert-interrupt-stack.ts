import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * Enough resources that a revert with a concurrency of 1 is still running when the signal arrives.
 *
 * covers: AWS::SSM::Parameter
 */
export class DriftRevertInterruptStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    for (let i = 0; i < 30; i++) {
      new ssm.StringParameter(this, `Setting${i}`, {
        parameterName: `/${id}/setting-${i}`,
        stringValue: `declared-${i}`,
      });
    }
  }
}
