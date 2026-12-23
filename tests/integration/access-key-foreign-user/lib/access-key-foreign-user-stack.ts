import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/** The per-run name both stacks agree on, without a cross-stack reference between them. */
const USER_NAME_FROM_RUN = process.env.CDKD_FOREIGN_KEY_USER_NAME;
if (USER_NAME_FROM_RUN === undefined || USER_NAME_FROM_RUN === '') {
  throw new Error('CDKD_FOREIGN_KEY_USER_NAME is unset: run this fixture through verify.sh');
}
export const USER_NAME: string = USER_NAME_FROM_RUN;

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
