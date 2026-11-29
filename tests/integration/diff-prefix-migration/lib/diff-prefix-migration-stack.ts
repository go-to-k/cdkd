import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * go-to-k/cdkd#7316: deployed first with `--prefix-user-supplied-names`, so
 * each declared name below is created as `<stack>-<name>`. Phase 2
 * (`CDKD_TEST_V2=true`) changes the role's description, the managed policy's
 * statement and the user's tag. A deploy without the flag then renames the
 * role and the managed policy (their providers re-create them under the bare
 * name inside `update()`), while the user keeps its prefixed name, and the
 * unchanged `IdleRole` is not touched. `cdkd diff` must show exactly those two
 * replacements.
 *
 * covers: AWS::IAM::Role, AWS::IAM::ManagedPolicy, AWS::IAM::User
 */
export class DiffPrefixMigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const v2 = process.env.CDKD_TEST_V2 === 'true';

    const role = new iam.Role(this, 'NamedRole', {
      roleName: 'cdkd-integ-dpm-role',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: v2 ? 'cdkd 7316 v2' : 'cdkd 7316 v1',
    });

    new iam.ManagedPolicy(this, 'NamedMp', {
      managedPolicyName: 'cdkd-integ-dpm-mp',
      roles: [role],
      statements: [
        new iam.PolicyStatement({
          actions: [v2 ? 'sqs:ReceiveMessage' : 'sqs:SendMessage'],
          resources: ['*'],
        }),
      ],
    });

    // Unchanged in phase 2: the deploy never hands it to its provider, so it
    // keeps its prefixed name and nothing asks about it.
    new iam.Role(this, 'IdleRole', {
      roleName: 'cdkd-integ-dpm-idle',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });

    // Updated in phase 2, but an IAM user's update never renames it.
    const user = new iam.User(this, 'NamedUser', { userName: 'cdkd-integ-dpm-user' });
    cdk.Tags.of(user).add('cdkd-7316-phase', v2 ? '2' : '1');
  }
}
