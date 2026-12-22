import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * L1 with explicit names and only SDK-handled properties, so every resource stays on the SDK
 * route.
 */
export class IamUserGroupFixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new iam.CfnUser(this, 'BaseUser', { userName: 'cdkd-iufo-base' });

    if (process.env.WITH_ORPHANS === 'true') {
      const suffix = process.env.ORPHAN_FIX_FORWARD === 'true' ? '-b' : '';
      const denyAll = 'arn:aws:iam::aws:policy/AWSDenyAll';
      const policies = [
        {
          policyName: 'iufo-inline',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [{ Effect: 'Deny', Action: 'logs:CreateLogGroup', Resource: '*' }],
          },
        },
      ];
      new iam.CfnUser(this, 'UserA', {
        userName: `cdkd-iufo-user-a${suffix}`,
        managedPolicyArns: [denyAll],
        policies,
      });
      new iam.CfnUser(this, 'UserC', { userName: `cdkd-iufo-user-c${suffix}`, policies });
      new iam.CfnGroup(this, 'GroupA', {
        groupName: `cdkd-iufo-group-a${suffix}`,
        managedPolicyArns: [denyAll],
        policies,
      });
      new iam.CfnGroup(this, 'GroupC', { groupName: `cdkd-iufo-group-c${suffix}`, policies });
    }
  }
}
