import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::IAM::Role
 * covers: AWS::SQS::Queue
 */
export class RollbackExplicitNameRewriteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'rollback-explicit-name-rewrite');

    const suffix = process.env.ROLE_SUFFIX ?? 'a';
    const role = new iam.CfnRole(this, 'NamedRole', {
      roleName: `cdkd-integ-rbrw-${suffix}`,
      description:
        'cdkd-integ rollback-explicit-name-rewrite subject' +
        (process.env.ROLE_DESCRIPTION_V2 === 'true' ? ' v2' : ''),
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

    if (process.env.INJECT_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      failing.addDependency(role);
    }
  }
}
