import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cfn from 'aws-cdk-lib/aws-cloudformation';

/**
 * An update whose AWS side effect clears a declared property the template left
 * unchanged (go-to-k/cdkd#8175). Removing a SELF_MANAGED stack set's
 * `ManagedExecution` makes its handler call `UpdateStackSet` without
 * `Description`, and AWS clears it, under CloudFormation too. Cloud Control
 * applies cdkd's patch to the live model, so no later deploy sent the
 * description again, and `cdkd diff` / `cdkd drift` showed nothing. cdkd now
 * proves the loss from the record's snapshot and the read-back, and sends the
 * template's value once more.
 *
 * The stack set has no instances, so no stack is created in any account; the
 * two roles are the SELF_MANAGED administration and execution roles.
 *
 * covers: AWS::CloudFormation::StackSet
 *
 * Environment (verify.sh sets each phase inline):
 *   CSR_PHASE   1: Description + ManagedExecution { Active: true }.
 *               2: ManagedExecution removed, Description unchanged.
 *   CSR_SUFFIX  a per-run name suffix (IAM role names are account-wide).
 */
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
