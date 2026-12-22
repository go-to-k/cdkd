import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/** The fixed name both stacks agree on, without a cross-stack reference between them. */
export const USER_NAME = 'CdkdForeignKeyUserOwner-user';

export class UserOwnerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    // CDKD_TEST_NO_USER=true removes the user from this stack's template.
    if (process.env.CDKD_TEST_NO_USER !== 'true') {
      new iam.CfnUser(this, 'User', { userName: USER_NAME });
    }
  }
}

export class KeyHolderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new iam.CfnAccessKey(this, 'Key', { userName: USER_NAME });
  }
}
