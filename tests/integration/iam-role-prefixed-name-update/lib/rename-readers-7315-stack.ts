import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

export const RENAME_7315_ROLE_NAME = 'cdkd-integ-7315-role';
export const RENAME_7315_POLICY_NAME = 'cdkd-integ-7315-mp';

/**
 * A separate stack because --prefix-user-supplied-names applies stack-wide.
 * covers: AWS::IAM::Role, AWS::IAM::ManagedPolicy
 */
export class RenameReaders7315Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const role = new iam.Role(this, 'NamedRole', {
      roleName: RENAME_7315_ROLE_NAME,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: process.env.CDKD_TEST_7315_V2 === 'true' ? 'cdkd 7315 v2' : 'cdkd 7315 v1',
    });
    new iam.ManagedPolicy(this, 'NamedMp', {
      managedPolicyName: RENAME_7315_POLICY_NAME,
      roles: [role],
      statements: [new iam.PolicyStatement({ actions: ['sqs:SendMessage'], resources: ['*'] })],
    });
  }
}
