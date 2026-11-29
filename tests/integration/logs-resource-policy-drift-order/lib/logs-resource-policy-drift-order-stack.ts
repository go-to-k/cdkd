import * as cdk from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';

/**
 * One account-scoped CloudWatch Logs resource policy (Cloud Control-routed)
 * whose `PolicyDocument` STRING lists two values at each unordered position:
 * `Principal.Service`, `Action` and `Resource`, each in a non-sorted order.
 * CloudWatch Logs returns such lists in either order from read to read
 * (go-to-k/cdkd#7264). The `Resource` ARNs name log groups that need not
 * exist.
 */
export class LogsResourcePolicyDriftOrderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const groupArn = (suffix: string): string =>
      `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:/cdkd-integ/${this.stackName}-${suffix}:*`;

    const policy = new logs.CfnResourcePolicy(this, 'Rp', {
      policyName: `${this.stackName}-rp`,
      policyDocument: this.toJsonString({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'DeliverToFixtureGroups',
            Effect: 'Allow',
            Principal: { Service: ['events.amazonaws.com', 'delivery.logs.amazonaws.com'] },
            Action: ['logs:PutLogEvents', 'logs:CreateLogStream'],
            Resource: [groupArn('zeta'), groupArn('alpha')],
          },
        ],
      }),
    });

    new cdk.CfnOutput(this, 'PolicyName', { value: policy.policyName });
  }
}

/**
 * A MEASUREMENT of the object-form sibling go-to-k/cdkd#7264 left unmeasured,
 * in its own stack so `cdkd drift --revert` on the policy's stack never writes
 * it: a log group whose log-group-scoped `ResourcePolicyDocument` lists two
 * service principals. verify.sh reports, never fails on, whether its reads
 * reorder and whether drift reports it.
 */
export class LogsResourcePolicyDriftOrderGroupStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const groupName = `/cdkd-integ/${this.stackName}-lg`;
    const group = new logs.CfnLogGroup(this, 'Lg', {
      logGroupName: groupName,
      retentionInDays: 1,
      resourcePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'DeliverToThisGroup',
            Effect: 'Allow',
            Principal: { Service: ['events.amazonaws.com', 'delivery.logs.amazonaws.com'] },
            Action: ['logs:PutLogEvents', 'logs:CreateLogStream'],
            Resource: `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:${groupName}:*`,
          },
        ],
      },
    });
    group.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'LogGroupName', { value: groupName });
  }
}
