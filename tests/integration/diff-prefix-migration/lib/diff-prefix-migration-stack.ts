import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * go-to-k/cdkd#7316: deployed first with `--prefix-user-supplied-names`, so
 * each declared name below is created as `<stack>-<name>`. Phase 2
 * (`CDKD_TEST_V2=true`) changes the role's description, the managed policy's
 * statement and the user's tag. A deploy without the flag then renames the
 * role and the managed policy (their providers re-create them under the bare
 * name inside `update()`), while the user keeps its prefixed name, and the
 * unchanged `IdleRole` is not touched. `cdkd diff` must show exactly those
 * replacements.
 *
 * go-to-k/cdkd#7324: the engine makes each rename a create-first replacement.
 * `KeptRole` carries `UpdateReplacePolicy: Retain`, so its old prefixed copy
 * is kept. `CDKD_TEST_FAIL=true` adds a queue AWS refuses, ordered after the
 * renamed role, so that deploy fails after the role's replacement was created:
 * the old prefixed copy, deleted only once every other change succeeded, is
 * still there for the rollback.
 *
 * covers: AWS::IAM::Role, AWS::IAM::ManagedPolicy, AWS::IAM::User, AWS::SQS::Queue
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

    // go-to-k/cdkd#7324: renamed in phase 2 like NamedRole; `UpdateReplacePolicy:
    // Retain` alone (its DeletionPolicy stays Delete), so the old copy is kept.
    const kept = new iam.Role(this, 'KeptRole', {
      roleName: 'cdkd-integ-dpm-kept',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: v2 ? 'cdkd 7324 v2' : 'cdkd 7324 v1',
    });
    (kept.node.defaultChild as iam.CfnRole).cfnOptions.updateReplacePolicy =
      cdk.CfnDeletionPolicy.RETAIN;

    if (process.env.CDKD_TEST_FAIL === 'true') {
      // Out-of-range retention (valid range is [60, 1209600]): AWS rejects
      // CreateQueue. After the renamed role, so its replacement exists first.
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: 'cdkd-integ-dpm-failing',
        messageRetentionPeriod: 9999999,
      });
      failing.node.addDependency(role);
    }

    // Updated in phase 2, but an IAM user's update never renames it.
    const user = new iam.User(this, 'NamedUser', { userName: 'cdkd-integ-dpm-user' });
    cdk.Tags.of(user).add('cdkd-7316-phase', v2 ? '2' : '1');
  }
}
