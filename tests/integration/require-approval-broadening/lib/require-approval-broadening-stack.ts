import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * An IAM role and an inline policy whose changes cover what `cdkd diff
 * --fail-on=broadening` and `cdkd deploy --require-approval=broadening` tell
 * apart (issue #4601). `cdk.json` sets `"requireApproval": "broadening"`, so a
 * deploy without the flag reads the level from there. `CDKD_TEST_UPDATE`
 * selects the phase:
 *
 * - unset: the baseline. Creating the role (a trust policy) broadens.
 * - `describe`: the role's `Description` changes and the policy drops its
 *   `s3:ListBucket` statement, which grants nothing. The policy keeps a
 *   statement on the role's own ARN (`Fn::GetAtt`), so this phase also proves
 *   the unchanged statement compares as equal: the recorded ARN against the
 *   diff's resolved one, not against the intrinsic.
 * - `describe,move`: move the read grant to a second policy on the same role.
 * - `broaden`: the same as describe, plus an `s3:PutObject` statement.
 * - `,queue` added: a named queue whose resource policy grants the account
 *   `sqs:SendMessage` on the queue's ARN (`Fn::GetAtt`).
 * - `,queue2` added after it: the queue is renamed (a replacement) and its
 *   policy's action widens to `sqs:*` in the same deploy, so the policy row
 *   is resolved against the queue being replaced (go-to-k/cdkd#7804).
 *
 * The bucket ARNs name no real bucket: the policy is only ever read back.
 *
 * covers: AWS::IAM::Role, AWS::IAM::Policy, AWS::SQS::Queue, AWS::SQS::QueuePolicy
 */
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
      // A CREATE keeps Ref tokens. Use the fixed name so this grant matches
      // the resolved principal on the existing policy exactly.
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
