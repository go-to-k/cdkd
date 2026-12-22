import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

/** Padding must push the role name past 64 chars so the IAM provider truncates it (with a hash). */
export class NoechoChangedValueArmStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const token = new cdk.CfnParameter(this, 'ChangedRoleTok', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_NOECHO_CV_TOKEN'] ?? 'CdkdNoEchoCvUnset',
    });
    token.overrideLogicalId('ChangedRoleTok');
    const role = new iam.CfnRole(this, 'NoEchoChangedRole', {
      roleName: cdk.Fn.sub('${ChangedRoleTok}-padding-past-the-iam-name-limit-0123456789'),
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
    });
    role.overrideLogicalId('NoEchoChangedRole');
  }
}
