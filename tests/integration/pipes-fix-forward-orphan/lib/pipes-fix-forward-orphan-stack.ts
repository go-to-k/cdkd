import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as pipes from 'aws-cdk-lib/aws-pipes';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Keep the role policy inline (exists before the pipes) and pipe properties SDK-handled (SDK
 * route).
 */
export class PipesFixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const source = new sqs.CfnQueue(this, 'Source', { queueName: 'cdkd-pffo-src' });
    const target = new sqs.CfnQueue(this, 'Target', { queueName: 'cdkd-pffo-tgt' });
    const role = new iam.CfnRole(this, 'PipeRole', {
      roleName: 'cdkd-pffo-pipe-role',
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'pipes.amazonaws.com' },
            Action: 'sts:AssumeRole',
            Condition: { StringEquals: { 'aws:SourceAccount': this.account } },
          },
        ],
      },
      policies: [
        {
          policyName: 'source-and-target',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Action: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes'],
                Resource: source.attrArn,
              },
              { Effect: 'Allow', Action: 'sqs:SendMessage', Resource: target.attrArn },
            ],
          },
        },
      ],
    });

    const pipe = (logicalId: string, name: string): void => {
      new pipes.CfnPipe(this, logicalId, {
        name,
        roleArn: role.attrArn,
        source: source.attrArn,
        target: target.attrArn,
        desiredState: 'STOPPED',
      });
    };

    pipe('BasePipe', 'cdkd-pffo-base');

    if (process.env.WITH_ORPHANS === 'true') {
      const suffix = process.env.ORPHAN_FIX_FORWARD === 'true' ? '-b' : '';
      pipe('OrphanA', `cdkd-pffo-a${suffix}`);
      pipe('OrphanC', `cdkd-pffo-c${suffix}`);
    }
  }
}
