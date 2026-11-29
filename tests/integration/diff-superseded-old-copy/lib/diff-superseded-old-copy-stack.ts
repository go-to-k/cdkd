import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * Issue #7235: an old copy a failed deploy kept in `supersededResources`.
 *
 * `CDKD_TEST_UPDATE` is a comma-separated mode list:
 * - `rename`: the role's create-only `RoleName` changes, so it is replaced
 *   create-first and its old copy waits for the cleanup phase;
 * - `fail`: a queue AWS refuses (retention out of range), created after the
 *   role, so a `--no-rollback` deploy fails after the replacement and keeps
 *   the old role in `supersededResources`;
 * - `desc`: an in-place description change, so the next deploy takes the
 *   change path rather than the no-change one.
 *
 * An IAM role, not an SSM parameter: cdkd treats a parameter as stateful, and
 * its replacement would need `--force-stateful-recreation`.
 */
export class DiffSupersededOldCopyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = new Set((process.env.CDKD_TEST_UPDATE ?? '').split(',').filter(Boolean));

    const role = new iam.Role(this, 'Role', {
      roleName: modes.has('rename') ? 'cdkd-integ-7235-role-b' : 'cdkd-integ-7235-role-a',
      description: modes.has('desc') ? 'old copy probe v2' : 'old copy probe',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });

    if (modes.has('fail')) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.addDependency(role.node.defaultChild as cdk.CfnResource);
    }
  }
}
