import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cfn from 'aws-cdk-lib/aws-cloudformation';

/** covers: AWS::CloudFormation::StackSet */
export class CcClearedSiblingResendStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CSR_PHASE ?? '1';
    const suffix = process.env.CSR_SUFFIX ?? 'local';
    const execName = `cdkd-csr-exec-${suffix}`;

    const admin = new iam.CfnRole(this, 'AdminRole', {
      roleName: `cdkd-csr-admin-${suffix}`,
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'cloudformation.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
      policies: [
        {
          policyName: 'assume-exec',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Action: 'sts:AssumeRole',
                Resource: `arn:${this.partition}:iam::*:role/${execName}`,
              },
            ],
          },
        },
      ],
    });
    const exec = new iam.CfnRole(this, 'ExecRole', {
      roleName: execName,
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { AWS: this.account }, Action: 'sts:AssumeRole' },
        ],
      },
      managedPolicyArns: [`arn:${this.partition}:iam::aws:policy/AWSDenyAll`],
    });

    const stackSet = new cfn.CfnStackSet(this, 'StackSet', {
      stackSetName: `cdkd-csr-ss-${suffix}`,
      permissionModel: 'SELF_MANAGED',
      administrationRoleArn: admin.attrArn,
      executionRoleName: execName,
      capabilities: ['CAPABILITY_IAM'],
      description: 'cdkd integ stack set description (#8175)',
      managedExecution: phase === '1' ? { Active: true } : undefined,
      tags: [{ key: 'cdkd-integ', value: 'issue-8175' }],
      templateBody: JSON.stringify({
        Resources: { Topic: { Type: 'AWS::SNS::Topic' } },
      }),
    });
    stackSet.addDependency(admin);
    stackSet.addDependency(exec);
  }
}
