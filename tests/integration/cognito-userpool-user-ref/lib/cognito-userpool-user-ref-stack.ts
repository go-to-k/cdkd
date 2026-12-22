import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';

export class CognitoUserPoolUserRefStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const pool = new cognito.UserPool(this, 'Pool', {
      userPoolName: `${this.stackName}-pool`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const group = new cognito.CfnUserPoolGroup(this, 'Group', {
      userPoolId: pool.userPoolId,
      groupName: 'admins',
    });

    const user = new cognito.CfnUserPoolUser(this, 'User', {
      userPoolId: pool.userPoolId,
      username: 'admin',
      messageAction: 'SUPPRESS',
    });

    // `user.ref` is under test: the Cloud Control id is `<poolId>|admin`, but CFn `Ref` is just
    // `admin`.
    new cognito.CfnUserPoolUserToGroupAttachment(this, 'Attach', {
      userPoolId: pool.userPoolId,
      groupName: group.ref,
      username: user.ref,
    });
  }
}
