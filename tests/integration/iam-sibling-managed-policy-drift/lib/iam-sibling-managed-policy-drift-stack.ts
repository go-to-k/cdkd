import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::User
 * covers: AWS::IAM::Group
 * covers: AWS::IAM::ManagedPolicy
 * covers: AWS::IAM::UserToGroupAddition
 */
export class IamSiblingManagedPolicyDriftStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // `shed` keeps a declared member in each list: drift skips undeclared ManagedPolicyArns / user
    // Groups and undeclared keys captured empty.
    const shed = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',').includes('shed');
    const keepMp = iam.ManagedPolicy.fromAwsManagedPolicyName('AWSDenyAll');

    const role = new iam.Role(this, 'Role', {
      roleName: 'cdkd-iam-sibling-mp-role',
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: shed
        ? [keepMp]
        : [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
      inlinePolicies: shed
        ? {
            'cdkd-6609-keep': new iam.PolicyDocument({
              statements: [new iam.PolicyStatement({ actions: ['sqs:ListQueues'], resources: ['*'] })],
            }),
          }
        : {
            'cdkd-6609-inline': new iam.PolicyDocument({
              statements: [new iam.PolicyStatement({ actions: ['sqs:ListQueues'], resources: ['*'] })],
            }),
          },
      ...(!shed && {
        permissionsBoundary: iam.ManagedPolicy.fromAwsManagedPolicyName('PowerUserAccess'),
      }),
    });
    const own = iam.ManagedPolicy.fromAwsManagedPolicyName('IAMUserChangePassword');
    const user = new iam.User(this, 'User', {
      userName: 'cdkd-iam-sibling-mp-user',
      managedPolicies: [shed ? keepMp : own],
    });
    const group = new iam.Group(this, 'Group', {
      groupName: 'cdkd-iam-sibling-mp-group',
      managedPolicies: [shed ? keepMp : own],
    });

    // Mode tokens are monotonic: every deploy after `late` must keep `late`.
    const updateMode = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',');
    const late = updateMode.includes('late');
    const shrink = updateMode.includes('shrink');
    const touch = updateMode.includes('touch');
    const drop = updateMode.includes('drop');
    const rename = updateMode.includes('rename');

    const mp = new iam.ManagedPolicy(this, 'Mp', {
      managedPolicyName: rename ? 'cdkd-iam-sibling-mp-policy2' : 'cdkd-iam-sibling-mp-policy',
      roles: [role],
      users: [user],
      groups: [group],
      statements: [
        new iam.PolicyStatement({
          actions: touch ? ['sqs:GetQueueUrl', 'sqs:ListQueues'] : ['sqs:GetQueueUrl'],
          resources: ['*'],
        }),
      ],
    });

    if (late) {
      new iam.Role(this, 'Attacher', {
        roleName: 'cdkd-iam-sibling-mp-attacher',
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        managedPolicies: drop ? [] : [mp],
      });
    }

    const addGroup = new iam.CfnGroup(this, 'AddGroup', { groupName: 'cdkd-iam-sibling-mp-addgroup' });
    const u1 = new iam.CfnUser(this, 'AddUser1', { userName: 'cdkd-iam-sibling-mp-add-u1' });
    const u2 = new iam.CfnUser(this, 'AddUser2', { userName: 'cdkd-iam-sibling-mp-add-u2' });
    const keepGroup = shed
      ? new iam.CfnGroup(this, 'KeepGroup', { groupName: 'cdkd-iam-sibling-mp-keepgroup' })
      : undefined;
    const u3 = new iam.CfnUser(this, 'AddUser3', {
      userName: 'cdkd-iam-sibling-mp-add-u3',
      groups: [keepGroup ? keepGroup.ref : group.groupName],
      ...(touch && { tags: [{ key: 'cdkd-6343', value: 'touch' }] }),
      policies: [
        {
          policyName: 'cdkd-6609-u3-inline',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Action: touch ? ['sqs:GetQueueUrl', 'sqs:ListQueues'] : 'sqs:ListQueues',
                Resource: '*',
              },
            ],
          },
        },
      ],
      ...(touch && {
        permissionsBoundary: `arn:${this.partition}:iam::aws:policy/PowerUserAccess`,
      }),
    });
    new iam.CfnUserToGroupAddition(this, 'Add', {
      groupName: addGroup.ref,
      users: [u1.ref, ...(shrink ? [] : [u2.ref]), ...(late && !drop ? [u3.ref] : [])],
    });
  }
}
