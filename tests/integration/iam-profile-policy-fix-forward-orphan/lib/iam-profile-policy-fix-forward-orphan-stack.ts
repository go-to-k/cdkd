import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

export class IamProfilePolicyFixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const baseRole = new iam.CfnRole(this, 'BaseRole', {
      roleName: 'cdkd-ippfo-base-role',
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'ec2.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
    });
    const baseGroup = new iam.CfnGroup(this, 'BaseGroup', { groupName: 'cdkd-ippfo-base-group' });

    if (process.env.WITH_ORPHANS === 'true') {
      const suffix = process.env.ORPHAN_FIX_FORWARD === 'true' ? '-b' : '';
      const policyDocument = {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Deny', Action: 'logs:CreateLogGroup', Resource: '*' }],
      };
      new iam.CfnInstanceProfile(this, 'ProfileA', {
        instanceProfileName: `cdkd-ippfo-profile-a${suffix}`,
        roles: [baseRole.ref],
      });
      new iam.CfnInstanceProfile(this, 'ProfileC', {
        instanceProfileName: `cdkd-ippfo-profile-c${suffix}`,
        roles: [baseRole.ref],
      });
      new iam.CfnManagedPolicy(this, 'PolicyA', {
        managedPolicyName: `cdkd-ippfo-policy-a${suffix}`,
        policyDocument,
        groups: [baseGroup.ref],
        roles: [baseRole.ref],
      });
      new iam.CfnManagedPolicy(this, 'PolicyC', {
        managedPolicyName: `cdkd-ippfo-policy-c${suffix}`,
        policyDocument,
        roles: [baseRole.ref],
      });
    }
  }
}
