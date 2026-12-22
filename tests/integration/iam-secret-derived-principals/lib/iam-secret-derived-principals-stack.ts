import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

export class IamSecretDerivedPrincipalsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const secretName = process.env.SDP_SECRET_NAME ?? 'cdkd-integ-sdp-unset';
    const fromSecret = (jsonField: string): string =>
      cdk.SecretValue.secretsManager(secretName, { jsonField }).unsafeUnwrap();

    const addedRole = new iam.Role(this, 'AddedRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Added to the secret-named policy by the update (cdkd integ)',
    });
    const addedGroup = new iam.Group(this, 'AddedGroup');

    const actions = update
      ? ['logs:DescribeLogGroups', 'logs:GetLogEvents']
      : ['logs:DescribeLogGroups'];
    new iam.CfnManagedPolicy(this, 'SecretPolicy', {
      description: 'Attached to a role named through a secret (cdkd integ)',
      policyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: actions, Resource: '*' }],
      },
      roles: update ? [fromSecret('role'), addedRole.roleName] : [fromSecret('role')],
    });

    const member = new iam.CfnUser(this, 'SecretMember', {
      groups: update ? [fromSecret('group'), addedGroup.groupName] : [fromSecret('group')],
    });

    new iam.CfnPolicy(this, 'SecretInlinePolicy', {
      policyName: 'cdkd-integ-sdp-inline',
      policyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: actions, Resource: '*' }],
      },
      roles: update ? [fromSecret('role'), addedRole.roleName] : [fromSecret('role')],
    });
    const additionGroup = new iam.Group(this, 'AdditionGroup');
    new iam.CfnUserToGroupAddition(this, 'SecretGroupAddition', {
      groupName: additionGroup.groupName,
      users: update ? [fromSecret('user'), member.ref] : [fromSecret('user')],
    });
  }
}
