import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/**
 * Issue #7243: a nested stack's old copy of a replaced resource whose delete
 * failed is retried by the next deploy, though no template changed.
 *
 * Root -> `Child` (role `cdkd-integ-7243-child-role-*`) -> `Grand` (role
 * `cdkd-integ-7243-grand-role-*`). `CDKD_TEST_UPDATE=rename` renames both
 * roles (a create-only `RoleName`), so each is replaced create-first and its
 * old copy waits for the root's cleanup. `verify.sh` adds each old role to an
 * instance profile created outside the stack first, so IAM refuses the delete
 * (`DeleteConflict`); it then removes them and redeploys the same template.
 *
 * Two levels, so both the root's row (settled in memory) and the child's row
 * of the grandchild (settled in the child's own queued pass) are exercised.
 * IAM roles, not SSM parameters: cdkd treats a parameter as stateful.
 */
class GrandStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, rename: boolean) {
    super(scope, id);
    new iam.Role(this, 'Role', {
      roleName: rename ? 'cdkd-integ-7243-grand-role-b' : 'cdkd-integ-7243-grand-role-a',
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
    });
  }
}

class ChildStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, rename: boolean) {
    super(scope, id);
    new iam.Role(this, 'Role', {
      roleName: rename ? 'cdkd-integ-7243-child-role-b' : 'cdkd-integ-7243-child-role-a',
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
    });
    new GrandStack(this, 'Grand', rename);
  }
}

export class NestedOldCopyRetryStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = new Set((process.env.CDKD_TEST_UPDATE ?? '').split(',').filter(Boolean));
    new ChildStack(this, 'Child', modes.has('rename'));
  }
}
