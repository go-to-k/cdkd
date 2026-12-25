import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

const awsManaged = (name: string): string => `arn:aws:iam::aws:policy/${name}`;

/**
 * `fail` and `failAgain` attach one policy and then fail on one that does not exist. Two sibling
 * resources attach policies of their own to the same role, which no revert may touch. `rules` opens
 * one port and then fails on a rule AWS cannot parse, so AWS also refuses to undo that rule.
 */
export class FailedUpdateAcceptedWriteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const extra: Record<string, string[]> = {
      base: [],
      fail: ['AmazonSQSReadOnlyAccess', 'CdkdNoSuchPolicy'],
      failAgain: ['AmazonSNSReadOnlyAccess', 'CdkdNoSuchPolicy'],
      rules: [],
      third: ['AmazonSNSReadOnlyAccess'],
    };
    const mode = process.env.CDKD_TEST_MODE ?? 'base';
    const role = new iam.CfnRole(this, 'Role', {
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
      managedPolicyArns: ['AmazonS3ReadOnlyAccess', ...extra[mode]!].map(awsManaged),
    });
    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.0.0.0/16' });
    const ports = mode === 'rules' ? { 443: '10.0.0.0/8', 22: '10.9.0.0/16', 23: '10.0.0.0/33' } : { 443: '10.0.0.0/8' };
    const group = new ec2.CfnSecurityGroup(this, 'Group', {
      groupDescription: 'cdkd failed-update-accepted-write',
      vpcId: vpc.ref,
      securityGroupIngress: Object.entries(ports)
        .sort(([, a], [, b]) => Number(a.endsWith('/33')) - Number(b.endsWith('/33')))
        .map(([port, cidrIp]) => ({
          ipProtocol: 'tcp',
          fromPort: Number(port),
          toPort: Number(port),
          cidrIp,
        })),
    });
    new cdk.CfnOutput(this, 'GroupId', { value: group.attrGroupId });
    const document = {
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Action: 'sqs:ListQueues', Resource: '*' }],
    };
    new iam.CfnManagedPolicy(this, 'SiblingManaged', {
      roles: [role.ref],
      policyDocument: document,
    });
    new iam.CfnPolicy(this, 'SiblingInline', {
      policyName: 'SiblingInline',
      roles: [role.ref],
      policyDocument: document,
    });
    new cdk.CfnOutput(this, 'RoleName', { value: role.ref });
  }
}
