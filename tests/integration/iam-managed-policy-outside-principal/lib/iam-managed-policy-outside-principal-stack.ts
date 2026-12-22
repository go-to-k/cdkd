import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

export class IamManagedPolicyOutsidePrincipalStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const removed = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',').includes('removed');
    const statements = [new iam.PolicyStatement({ actions: ['s3:ListAllMyBuckets'], resources: ['*'] })];

    const role = new iam.Role(this, 'Role', { assumedBy: new iam.AccountRootPrincipal() });
    new iam.ManagedPolicy(this, 'Declared', { statements, roles: [role] });

    if (!removed) {
      new iam.ManagedPolicy(this, 'Removed', { statements });
      role.addManagedPolicy(new iam.ManagedPolicy(this, 'RoleSide', { statements }));
    }
  }
}
