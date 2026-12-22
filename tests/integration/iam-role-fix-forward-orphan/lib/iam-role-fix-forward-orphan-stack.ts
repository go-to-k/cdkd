import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

export class IamRoleFixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const assumeRolePolicyDocument = {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: { Service: 'lambda.amazonaws.com' },
          Action: 'sts:AssumeRole',
        },
      ],
    };

    new iam.CfnRole(this, 'BaseRole', {
      roleName: 'cdkd-irffo-base',
      assumeRolePolicyDocument,
    });

    if (process.env.WITH_ORPHANS === 'true') {
      const fixForward = process.env.ORPHAN_FIX_FORWARD === 'true';
      const suffix = fixForward ? '-b' : '';
      // Deliberately refused by AWS (MalformedPolicyDocument); the synth warning about this
      // Resource is expected.
      const refused: iam.CfnRole.PolicyProperty[] = fixForward
        ? []
        : [
            {
              policyName: 'irffo-refused',
              policyDocument: {
                Version: '2012-10-17',
                Statement: [
                  { Effect: 'Allow', Action: 'logs:CreateLogGroup', Resource: 'not-an-arn' },
                ],
              },
            },
          ];
      new iam.CfnRole(this, 'OrphanA', {
        roleName: `cdkd-irffo-a${suffix}`,
        assumeRolePolicyDocument,
        policies: [
          {
            policyName: 'irffo-inline',
            policyDocument: {
              Version: '2012-10-17',
              Statement: [{ Effect: 'Allow', Action: 'logs:CreateLogGroup', Resource: '*' }],
            },
          },
          ...refused,
        ],
        tags: [{ key: 'cdkd-integ', value: 'iam-role-fix-forward-orphan' }],
      });
      new iam.CfnRole(this, 'OrphanC', {
        roleName: `cdkd-irffo-c${suffix}`,
        assumeRolePolicyDocument,
        ...(refused.length > 0 && { policies: refused }),
        tags: [{ key: 'cdkd-integ', value: 'iam-role-fix-forward-orphan' }],
      });

    }
  }
}
