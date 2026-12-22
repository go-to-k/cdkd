import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

// covers: AWS::IAM::Policy
/** covers: AWS::IAM::Role, AWS::IAM::Group, AWS::Lambda::Function */
export class IamRolePrefixedNameUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updating = process.env.CDKD_TEST_UPDATE === 'true';
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const rolePath = process.env.CDKD_TEST_ROLE_PATH === 'true';

    const statements = [
      new iam.PolicyStatement({
        actions: ['logs:CreateLogGroup'],
        resources: ['*'],
      }),
    ];
    if (updating) {
      statements.push(
        new iam.PolicyStatement({
          actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
          resources: ['*'],
        })
      );
    }

    const role = new iam.Role(this, 'Role', {
      roleName: `${cdk.Stack.of(this).stackName}-role`,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: {
        own: new iam.PolicyDocument({ statements }),
      },
      ...(removal
        ? {}
        : {
            description: 'cdkd f1160 removal-reset probe',
            maxSessionDuration: cdk.Duration.hours(2),
          }),
    });
    // Values differ from MaxSessionDuration's 7200 so a dropped send shows; override as CDK may
    // not model it.
    if (!removal) {
      (role.node.defaultChild as iam.CfnRole).addPropertyOverride(
        'MaxSigninSessionDuration',
        updating ? 14400 : 10800
      );
    }

    const pathRole = new iam.Role(this, 'PathRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      ...(rolePath ? { path: '/cdkd-4739/' } : {}),
    });
    pathRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['logs:CreateLogGroup'], resources: ['*'] })
    );
    new iam.ManagedPolicy(this, 'PathManaged', {
      managedPolicyName: `${cdk.Stack.of(this).stackName}-path-managed`,
      roles: [pathRole],
      statements: [
        new iam.PolicyStatement({ actions: ['logs:CreateLogStream'], resources: ['*'] }),
      ],
    });
    new lambda.Function(this, 'PathFn', {
      functionName: `${cdk.Stack.of(this).stackName}-path-fn`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({ ok: true });'),
      role: pathRole,
    });

    if (process.env.CDKD_TEST_DROP_HELD !== 'true') {
      new iam.Role(this, 'HeldRole', {
        roleName: `${cdk.Stack.of(this).stackName}-held-role`,
        assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      });
      new iam.Group(this, 'HeldGroup', {
        groupName: `${cdk.Stack.of(this).stackName}-held-group`,
      });
    }

    if (process.env.CDKD_TEST_6808 === 'true') {
      const prefix = cdk.Stack.of(this).stackName;
      const reRole = new iam.CfnRole(this, 'ReRole', {
        roleName: `${prefix}-re-role`,
        assumeRolePolicyDocument: {
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Principal: { Service: 'ec2.amazonaws.com' },
              Action: 'sts:AssumeRole',
            },
          ],
        },
      });
      const reGroup = new iam.CfnGroup(this, 'ReGroup', { groupName: `${prefix}-re-group` });
      new iam.CfnInstanceProfile(this, 'ReProfile', {
        instanceProfileName: `${prefix}-re-profile`,
        roles: [reRole.ref],
      });
      new iam.CfnUser(this, 'ReMember', { userName: `${prefix}-re-member`, groups: [reGroup.ref] });
    }
  }
}
