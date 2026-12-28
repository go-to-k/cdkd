import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * IAM CreateRole checks the name BEFORE the boundary, so the missing policy fails only the
 * re-create, after `--replace` deletes the old role.
 * covers: AWS::IAM::Role
 */
export class ReplaceDeleteFirstFailedRollbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'replace-delete-first-failed-rollback');

    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const fail = modes.includes('fail');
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
    // Logical id must stay `Role`: verify.sh matches cdkd output and state by it.
    (role.node.defaultChild as iam.CfnRole).overrideLogicalId('Role');

    // `stop`: a role the failing deploy creates first, which verify.sh holds in an instance profile so
    // the rollback's delete of it fails after the re-create of `Role` (#9514).
    if (modes.includes('stop')) {
      const stop = new iam.Role(this, 'StopRole', {
        roleName: 'cdkd-integ-rdffr-stop-role',
        assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      });
      stop.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      (stop.node.defaultChild as iam.CfnRole).overrideLogicalId('StopRole');
      role.node.addDependency(stop);
    }
  }
}
