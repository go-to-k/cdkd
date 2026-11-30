import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * Fixture for issue #7340: a `cdkd deploy --replace` whose delete-first
 * fallback deleted the old resource of a CREATE-FIRST type, and whose new
 * create then failed, must be re-created by the rollback (automatic and
 * `cdkd rollback`), as it is for the delete-first types since #6958.
 *
 * covers: AWS::IAM::Role
 *
 * One role with a FIXED `roleName`:
 *
 *   - baseline: `Path: /`, a description and a 2 h session limit (the
 *     pre-deploy properties the re-created role must carry again).
 *   - `CDKD_TEST_UPDATE=fail`: `Path` moves to `/cdkd-7340/` (create-only, a
 *     replacement) and `PermissionsBoundary` names a managed policy that does
 *     not exist. Measured on IAM: `CreateRole` checks the name BEFORE the
 *     boundary, so the create-first attempt collides (`EntityAlreadyExists`),
 *     `--replace` deletes the old role, and the re-create under the same name
 *     fails `NoSuchEntity` on the boundary, creating nothing.
 */
export class ReplaceDeleteFirstFailedRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'replace-delete-first-failed-rollback');

    const fail = process.env.CDKD_TEST_UPDATE === 'fail';
    const role = new iam.Role(this, 'Role', {
      roleName: 'cdkd-integ-rdffr-role',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'cdkd #7340 baseline role',
      maxSessionDuration: cdk.Duration.hours(2),
      path: fail ? '/cdkd-7340/' : '/',
      ...(fail && {
        permissionsBoundary: iam.ManagedPolicy.fromManagedPolicyArn(
          this,
          'MissingBoundary',
          `arn:${cdk.Aws.PARTITION}:iam::${cdk.Aws.ACCOUNT_ID}:policy/cdkd-integ-rdffr-missing-boundary`
        ),
      }),
    });
    role.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // A stable logical id: verify.sh greps cdkd's lines and reads state by it.
    (role.node.defaultChild as iam.CfnRole).overrideLogicalId('Role');
  }
}
