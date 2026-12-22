import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/** IAM roles, not SSM parameters: cdkd treats a parameter as stateful. */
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
