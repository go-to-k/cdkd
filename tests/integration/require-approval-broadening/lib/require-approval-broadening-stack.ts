import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** covers: AWS::IAM::Role, AWS::IAM::Policy, AWS::SQS::Queue, AWS::SQS::QueuePolicy */
export class RequireApprovalBroadeningStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const described = modes.includes('describe') || modes.includes('broaden');
    const broadened = modes.includes('broaden');
    const objects = 'arn:aws:s3:::cdkd-integ-4601-no-such-bucket/*';

    const roleName = 'cdkd-integ-4601-broadening';
    const mixed = modes.includes('mixed');
    const role = new iam.Role(this, 'Role', {
      roleName,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com', mixed
        ? { conditions: { StringEquals: { 'aws:RequestedRegion': 'us-east-1' } } }
        : {}),
      description: mixed ? 'mixed update' : described ? 'cdkd integ 4601 v2' : 'cdkd integ 4601 v1',
    });

    const read = new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [objects] });
    const move = modes.includes('move');
    if (move) {
      // A CREATE keeps Ref tokens, so use the fixed role name to match the existing policy's
      // resolved principal exactly.
      new iam.CfnPolicy(this, 'MovedProbe', {
        policyName: 'moved-read',
        roles: [roleName],
        policyDocument: new iam.PolicyDocument({ statements: [read] }).toJSON(),
      }).node.addDependency(role);
    }
    const statements = [
      ...(move ? [] : [read]),
      new iam.PolicyStatement({ actions: ['iam:GetRole'], resources: [role.roleArn] }),
    ];
    if (!described) {
      statements.push(
        new iam.PolicyStatement({
          actions: ['s3:ListBucket'],
          resources: ['arn:aws:s3:::cdkd-integ-4601-no-such-bucket'],
        })
      );
    }
    if (broadened) {
      statements.push(new iam.PolicyStatement({ actions: ['s3:PutObject'], resources: [objects] }));
    }
    new iam.Policy(this, 'Probe', {
      policyName: 'broadening-probe',
      roles: [role],
      statements,
    });

    if (modes.includes('queue')) {
      const renamed = modes.includes('queue2');
      const queue = new sqs.Queue(this, 'Queue', {
        queueName: renamed ? 'cdkd-integ-7804-b' : 'cdkd-integ-7804-a',
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      queue.addToResourcePolicy(
        new iam.PolicyStatement({
          principals: [new iam.AccountRootPrincipal()],
          actions: [renamed ? 'sqs:*' : 'sqs:SendMessage'],
          resources: [queue.queueArn],
        })
      );
    }
  }
}
