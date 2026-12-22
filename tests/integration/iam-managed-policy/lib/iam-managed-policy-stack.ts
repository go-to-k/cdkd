import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

// covers: AWS::IAM::ManagedPolicy
export class IamManagedPolicyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const role = new iam.Role(this, 'ServiceRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Test role for cdkd IAM ManagedPolicy integ',
    });
    const secondRole = new iam.Role(this, 'SecondRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Second test role for cdkd IAM ManagedPolicy integ',
    });

    new iam.ManagedPolicy(this, 'ReadLogsPolicy', {
      description: 'Grants read access to CloudWatch Logs (cdkd integ test)',
      document: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            effect: iam.Effect.ALLOW,
            actions: ['logs:DescribeLogGroups', 'logs:GetLogEvents'],
            resources: ['*'],
          }),
        ],
      }),
      roles: [update ? secondRole : role],
    });

    new iam.CfnInstanceProfile(this, 'Profile', {
      roles: [update ? secondRole.roleName : role.roleName],
    });

    const groupA = new iam.Group(this, 'GroupA');
    const groupB = new iam.Group(this, 'GroupB');
    const memberA = new iam.User(this, 'MemberA');
    new iam.User(this, 'MemberB', { groups: [update ? groupA : groupB] });
    const memberC = new iam.User(this, 'MemberC');
    new iam.CfnUserToGroupAddition(this, 'Membership', {
      groupName: groupA.groupName,
      users: [update ? memberC.userName : memberA.userName],
    });

    new cdk.CfnOutput(this, 'ServiceRoleArn', {
      value: role.roleArn,
      description: 'ARN of the service role the managed policy is attached to',
    });
  }
}
