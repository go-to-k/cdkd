import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';

class RoleChild extends cdk.NestedStack {
  readonly roleName: string;

  constructor(scope: Construct, id: string, props: cdk.NestedStackProps & { secretName: string }) {
    super(scope, id, props);
    // Logical id pinned: the child's cdkd state key and role name prefix is `<parent>~RoleChild`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('RoleChild');
    // Keep "Secret" out of this id: a credential-like output key is redacted anyway, making the
    // check vacuous.
    const role = new iam.CfnRole(this, 'ChildNamedRole', {
      roleName: cdk.SecretValue.secretsManager(props.secretName, { jsonField: 'crole' }).unsafeUnwrap(),
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
    });
    role.overrideLogicalId('ChildNamedRole');
    this.roleName = role.ref;
  }
}

export class SecretDerivedNestedOutputStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const secretName = process.env.SDIN_SECRET_NAME ?? 'cdkd-integ-sdin-unset';
    const child = new RoleChild(this, 'RoleChild', { secretName });
    const reader = new ssm.CfnParameter(this, 'ChildRoleReader', {
      name: process.env.SDIN_NO_PARAM_NAME ?? '/cdkd-integ/sdin-unset/child-role-name',
      type: 'String',
      value: child.roleName,
      description:
        process.env.SDIN_NO_EDIT === 'true' ? 'cdkd integ: reader edited' : 'cdkd integ: initial',
    });
    reader.overrideLogicalId('ChildRoleReader');
  }
}
