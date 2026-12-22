import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/** covers: AWS::SSM::Parameter */
export class StateBucketKmsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new ssm.StringParameter(this, 'Marker', {
      // Run-unique, so a run's cleanup never deletes another run's parameter.
      parameterName: `${this.stackName}-marker-${process.env.CDKD_KMS_IT_RUN_ID ?? 'local'}`,
      stringValue: process.env.CDKD_TEST_UPDATE === 'true' ? 'after-kms' : 'before-kms',
    });
  }
}
