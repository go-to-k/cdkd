import * as cdk from 'aws-cdk-lib';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';

/**
 * Keep each list non-sorted: CloudWatch Logs returns them in either order. The Resource log groups
 * need not exist.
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

/** Separate stack, so each `cdkd drift --revert` writes only its own arm. */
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
