import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * Use an IAM role, not an SSM parameter: replacing a stateful parameter needs
 * `--force-stateful-recreation`.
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
