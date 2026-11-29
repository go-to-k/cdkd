import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

/** The fixed names Phase 7315 of verify.sh asserts and sweeps. */
export const RENAME_7315_ROLE_NAME = 'cdkd-integ-7315-role';
export const RENAME_7315_POLICY_NAME = 'cdkd-integ-7315-mp';

/**
 * go-to-k/cdkd#7315: a named role and a customer managed policy attached to it
 * through its own `Roles`. Deployed first with `--prefix-user-supplied-names`
 * (the role is `<stack>-cdkd-integ-7315-role`), then without it while the
 * role's `Description` changes: the plan is an in-place UPDATE of the role,
 * whose provider renames it (a new physical id), and the managed policy, which
 * the diff calls unchanged, must follow it onto the new name in the same
 * deploy. A separate stack, because the prefix flag applies stack-wide.
 *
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
