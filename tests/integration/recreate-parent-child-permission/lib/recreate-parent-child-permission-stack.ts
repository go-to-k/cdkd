import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * covers: AWS::Lambda::Function
 * covers: AWS::Lambda::Permission
 */
export class RecreateParentChildPermissionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const role = new iam.CfnRole(this, 'FnRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'lambda.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
    });

    const fn = new lambda.CfnFunction(this, 'ParentFn', {
      functionName: `${this.stackName}-fn`,
      runtime: 'python3.12',
      handler: 'index.handler',
      role: role.attrArn,
      code: { zipFile: 'def handler(event, context):\n    return "ok"\n' },
    });

    new lambda.CfnPermission(this, 'ChildPermission', {
      action: 'lambda:InvokeFunction',
      functionName: fn.ref,
      principal: 'sns.amazonaws.com',
      sourceAccount: this.account,
    });
  }
}
