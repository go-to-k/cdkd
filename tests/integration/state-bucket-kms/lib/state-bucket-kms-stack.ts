import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Trivial stack for the state-bucket-kms integration test.
 *
 * The subject is the STATE BUCKET, not this stack: verify.sh deploys it into a
 * bucket that already holds SSE-S3 state, switches the bucket to a KMS key with
 * `cdkd bootstrap --state-kms-key-id`, and needs a deploy afterwards that rewrites
 * `state.json` (the UPDATE phase changes the parameter's value) so the new
 * object's encryption can be read back.
 *
 * covers: AWS::SSM::Parameter
 */
export class StateBucketKmsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new ssm.StringParameter(this, 'Marker', {
      // Run-unique, so a run's cleanup can never delete another run's parameter.
      parameterName: `${this.stackName}-marker-${process.env.CDKD_KMS_IT_RUN_ID ?? 'local'}`,
      stringValue: process.env.CDKD_TEST_UPDATE === 'true' ? 'after-kms' : 'before-kms',
    });
  }
}
