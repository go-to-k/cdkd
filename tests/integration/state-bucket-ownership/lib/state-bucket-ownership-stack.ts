import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * One asset-less resource, so a deploy writes a stack's state into the state bucket under test.
 * covers: AWS::SSM::Parameter
 */
export class StateBucketOwnershipStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new ssm.StringParameter(this, 'Marker', {
      stringValue: 'cdkd state-bucket-ownership integ',
    });
  }
}
